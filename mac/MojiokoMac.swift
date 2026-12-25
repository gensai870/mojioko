// mojioko-mac: mojiokoの画面から受け取った音声を、macOS標準の音声認識(Speech.framework / SpeechAnalyzer)で
// このMacの中だけで文字起こしする小さな補助アプリ。macOS 26以降。
//
// 守ること:
// - 待ち受けは 127.0.0.1 だけ(ほかの機器からは接続できない)
// - 許可した画面(Origin)以外からのリクエストは断る
// - 音声は一時ファイルに置き、終わったら(失敗しても)消す。外部への送信処理は持たない
//   (言語モデルのダウンロードだけは、macOS自身がAppleのサーバーから行う)
import AVFoundation
import Foundation
import Speech

let appVersion = "1.0.0"
let maxBodyBytes = 4 * 1024 * 1024 * 1024
let maxHeaderBytes = 32 * 1024

// MARK: - 文字起こし

struct Segment: Codable, Sendable {
    let start: Double
    let end: Double
    let text: String
}

enum Event: Sendable {
    case modelDownload(Double)
    case start(duration: Double)
    case segment(Segment, progress: Double)
}

struct AppError: LocalizedError {
    let message: String
    var errorDescription: String? { message }
}

/// 1つの結果(段落くらいの長さになることがある)を、句点・長い無音・文字数で区切る
func splitResult(_ text: AttributedString, fallbackStart: Double, fallbackEnd: Double) -> [Segment] {
    var out: [Segment] = []
    var buffer = ""
    var start: Double?
    var end = fallbackStart
    func flush() {
        let t = buffer.trimmingCharacters(in: .whitespacesAndNewlines)
        if !t.isEmpty { out.append(Segment(start: start ?? fallbackStart, end: max(end, start ?? fallbackStart), text: t)) }
        buffer = ""
        start = nil
    }
    for run in text.runs {
        let piece = String(text[run.range].characters)
        if let range = run.audioTimeRange, range.start.isNumeric, range.end.isNumeric {
            if start != nil, range.start.seconds - end > 3 { flush() }
            if start == nil { start = range.start.seconds }
            end = range.end.seconds
        }
        buffer += piece
        let last = piece.trimmingCharacters(in: .whitespaces).last
        if let last, "。？！?!.".contains(last) { flush() } else if buffer.count >= 120 { flush() }
    }
    if out.isEmpty && start == nil { end = fallbackEnd }
    flush()
    return out
}

func openAudio(_ url: URL) throws -> AVAudioFile {
    let file = try AVAudioFile(forReading: url)
    guard file.length > 0, file.processingFormat.sampleRate > 0 else { throw AppError(message: "音声を読み取れませんでした") }
    return file
}

/// 使う認識エンジン。新しいSpeechTranscriberが使えないMacでは、同じくMac内だけで動く音声入力用のエンジンを使う
func engineName() async -> String? {
    if SpeechTranscriber.isAvailable { return "SpeechTranscriber" }
    return await DictationTranscriber.supportedLocales.isEmpty ? nil : "DictationTranscriber"
}

func transcribe(_ file: AVAudioFile, language: String, emit: @escaping @Sendable (Event) throws -> Void) async throws {
    let wanted = Locale(identifier: language)
    if SpeechTranscriber.isAvailable, let locale = await SpeechTranscriber.supportedLocale(equivalentTo: wanted) {
        let t = SpeechTranscriber(locale: locale, transcriptionOptions: [], reportingOptions: [], attributeOptions: [.audioTimeRange])
        try await analyze(file, with: t, results: t.results, read: { ($0.text, $0.range) }, emit: emit)
    } else if let locale = await DictationTranscriber.supportedLocale(equivalentTo: wanted) {
        let t = DictationTranscriber(locale: locale, contentHints: [], transcriptionOptions: [.punctuation], reportingOptions: [], attributeOptions: [.audioTimeRange])
        try await analyze(file, with: t, results: t.results, read: { ($0.text, $0.range) }, emit: emit)
    } else {
        throw AppError(message: "このMacの音声認識は、この言語に対応していません: \(language)")
    }
}

func analyze<S: AsyncSequence & Sendable>(
    _ file: AVAudioFile, with module: any SpeechModule, results: S,
    read: @escaping @Sendable (S.Element) -> (AttributedString, CMTimeRange),
    emit: @escaping @Sendable (Event) throws -> Void
) async throws {
    // 初回だけ、言語モデルをmacOSがAppleからダウンロードする(音声は送られない)
    if let request = try await AssetInventory.assetInstallationRequest(supporting: [module]) {
        let progress = request.progress
        // 入っているときも一瞬ここを通るので、1秒以上かかるときだけ知らせる
        let reporter = Task {
            while true {
                try await Task.sleep(for: .seconds(1))
                try emit(.modelDownload(progress.fractionCompleted))
            }
        }
        defer { reporter.cancel() }
        do { try await request.downloadAndInstall() } catch {
            throw AppError(message: "macOSの言語モデルを用意できませんでした。ネットにつないでから、もう一度試してください(\(error.localizedDescription))")
        }
        reporter.cancel()
        _ = await reporter.result
    }

    let duration = Double(file.length) / file.processingFormat.sampleRate
    try emit(.start(duration: duration))

    let analyzer = SpeechAnalyzer(modules: [module])
    let collector = Task {
        for try await result in results {
            let (text, range) = read(result)
            let s = range.start.seconds, e = range.end.seconds
            let progress = duration > 0 ? min(1, max(0, e / duration)) : 0
            for seg in splitResult(text, fallbackStart: s, fallbackEnd: e) {
                try emit(.segment(seg, progress: progress))
            }
        }
    }
    try await withTaskCancellationHandler {
        do {
            if let last = try await analyzer.analyzeSequence(from: file) {
                try await analyzer.finalizeAndFinish(through: last)
            } else {
                await analyzer.cancelAndFinishNow()
            }
            try await collector.value
        } catch {
            collector.cancel()
            await analyzer.cancelAndFinishNow()
            throw error
        }
    } onCancel: {
        collector.cancel()
        Task { await analyzer.cancelAndFinishNow() }
    }
}

// MARK: - HTTP(127.0.0.1のみ)

struct Request {
    let method: String
    let path: String
    let query: [String: String]
    let headers: [String: String]
    var rest: Data // ヘッダーと一緒に読めた本文の先頭
}

/// 1接続ぶんのソケット。書き込みは1行ずつ順番に行う
final class Connection: @unchecked Sendable {
    let fd: Int32
    private let lock = NSLock()
    private var closed = false
    init(_ fd: Int32) { self.fd = fd }

    func write(_ data: Data) throws {
        lock.lock()
        defer { lock.unlock() }
        guard !closed else { throw AppError(message: "接続が切れました") }
        try data.withUnsafeBytes { raw in
            var sent = 0
            while sent < raw.count {
                let n = Darwin.write(fd, raw.baseAddress! + sent, raw.count - sent)
                if n < 0 && errno == EINTR { continue }
                if n <= 0 { throw AppError(message: "接続が切れました") }
                sent += n
            }
        }
    }

    func read(_ max: Int) -> Data? {
        var buf = [UInt8](repeating: 0, count: max)
        while true {
            let n = Darwin.read(fd, &buf, max)
            if n < 0 && errno == EINTR { continue }
            return n > 0 ? Data(buf[0..<n]) : nil
        }
    }

    /// 相手が接続を閉じたか(送信途中のタブが閉じられたときに、処理を止めるため)
    func peerClosed() -> Bool {
        lock.lock()
        defer { lock.unlock() }
        guard !closed else { return true }
        var b: UInt8 = 0
        let n = recv(fd, &b, 1, MSG_PEEK | MSG_DONTWAIT)
        return n == 0 || (n < 0 && errno != EAGAIN && errno != EWOULDBLOCK && errno != EINTR)
    }

    var isClosed: Bool { lock.withLock { closed } }

    func close() {
        lock.lock()
        defer { lock.unlock() }
        guard !closed else { return }
        closed = true
        // 本文を読み残したまま閉じると、断った理由が相手に届かないことがある。残りを読み捨ててから閉じる(最大30秒)
        shutdown(fd, SHUT_WR)
        var wait = timeval(tv_sec: 2, tv_usec: 0)
        setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &wait, socklen_t(MemoryLayout<timeval>.size))
        var sink = [UInt8](repeating: 0, count: 1 << 16)
        let limit = Date().addingTimeInterval(30)
        while Date() < limit, Darwin.read(fd, &sink, sink.count) > 0 {}
        Darwin.close(fd)
    }
}

func parseRequest(_ conn: Connection) -> Request? {
    var data = Data()
    let sep = Data("\r\n\r\n".utf8)
    while true {
        if let r = data.range(of: sep) {
            guard let head = String(data: data[..<r.lowerBound], encoding: .utf8) else { return nil }
            var lines = head.components(separatedBy: "\r\n")
            let first = lines.removeFirst().split(separator: " ")
            guard first.count == 3 else { return nil }
            var headers: [String: String] = [:]
            for line in lines {
                guard let c = line.firstIndex(of: ":") else { return nil }
                let key = line[..<c].lowercased()
                if headers[key] != nil && ["host", "origin", "content-length"].contains(key) { return nil }
                headers[key] = line[line.index(after: c)...].trimmingCharacters(in: .whitespaces)
            }
            guard let comps = URLComponents(string: String(first[1])) else { return nil }
            var query: [String: String] = [:]
            for q in comps.queryItems ?? [] { query[q.name] = q.value ?? "" }
            return Request(method: String(first[0]), path: comps.path, query: query, headers: headers, rest: Data(data[r.upperBound...]))
        }
        if data.count > maxHeaderBytes { return nil }
        guard let more = conn.read(8192) else { return nil }
        data.append(more)
    }
}

/// 同時に処理するのは1件だけ
final class Gate: @unchecked Sendable {
    private let lock = NSLock()
    private var busy = false
    func enter() -> Bool { lock.withLock { if busy { return false }; busy = true; return true } }
    func leave() { lock.withLock { busy = false } }
}

final class Server: Sendable {
    let port: UInt16
    let origins: Set<String>
    let workDir: URL
    let gate = Gate()

    init(port: UInt16, origins: Set<String>) throws {
        self.port = port
        self.origins = origins
        workDir = FileManager.default.temporaryDirectory.appendingPathComponent("mojioko-mac", isDirectory: true)
        // 前回の強制終了などで残った音声があれば消す
        try? FileManager.default.removeItem(at: workDir)
        try FileManager.default.createDirectory(at: workDir, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
    }

    func run() throws -> Never {
        signal(SIGPIPE, SIG_IGN)
        let fd = socket(AF_INET, SOCK_STREAM, 0)
        var yes: Int32 = 1
        setsockopt(fd, SOL_SOCKET, SO_REUSEADDR, &yes, socklen_t(MemoryLayout<Int32>.size))
        var addr = sockaddr_in()
        addr.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
        addr.sin_family = sa_family_t(AF_INET)
        addr.sin_port = port.bigEndian
        addr.sin_addr.s_addr = UInt32(0x7f00_0001).bigEndian // 127.0.0.1 だけ
        let ok = withUnsafePointer(to: &addr) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { bind(fd, $0, socklen_t(MemoryLayout<sockaddr_in>.size)) }
        }
        guard fd >= 0, ok == 0, listen(fd, 16) == 0 else { throw AppError(message: "ポート\(port)で待ち受けできません(errno \(errno))") }
        print("mojioko-mac \(appVersion): 127.0.0.1:\(port) 許可する画面: \(origins.sorted().joined(separator: ", "))")
        fflush(stdout)
        while true {
            let c = accept(fd, nil, nil)
            if c < 0 { usleep(100_000); continue }
            var timeout = timeval(tv_sec: 60, tv_usec: 0)
            setsockopt(c, SOL_SOCKET, SO_RCVTIMEO, &timeout, socklen_t(MemoryLayout<timeval>.size))
            let conn = Connection(c)
            Thread.detachNewThread { self.handle(conn) }
        }
    }

    private func respond(_ conn: Connection, _ status: String, origin: String?, json: [String: Any]? = nil, extra: [String] = []) {
        let body = json.flatMap { try? JSONSerialization.data(withJSONObject: $0) } ?? Data()
        var lines = ["HTTP/1.1 \(status)", "Connection: close", "Cache-Control: no-store", "Content-Length: \(body.count)"]
        if json != nil { lines.append("Content-Type: application/json; charset=utf-8") }
        if let origin { lines += ["Access-Control-Allow-Origin: \(origin)", "Vary: Origin"] }
        lines += extra
        try? conn.write(Data((lines.joined(separator: "\r\n") + "\r\n\r\n").utf8) + body)
    }

    private func handle(_ conn: Connection) {
        guard let req = parseRequest(conn) else {
            respond(conn, "400 Bad Request", origin: nil)
            conn.close()
            return
        }
        // Hostの確認(DNSリバインディング対策)と、Originの確認(mojiokoの画面以外は断る)
        let host = req.headers["host"] ?? ""
        guard host == "127.0.0.1:\(port)" || host == "localhost:\(port)",
              let origin = req.headers["origin"], origins.contains(origin) else {
            respond(conn, "403 Forbidden", origin: nil, json: ["error": "許可されていない接続元です"])
            conn.close()
            return
        }
        switch (req.method, req.path) {
        case ("OPTIONS", _):
            respond(conn, "204 No Content", origin: origin, extra: [
                "Access-Control-Allow-Methods: GET, POST",
                "Access-Control-Allow-Headers: Content-Type, X-Mojioko-Mac",
                "Access-Control-Allow-Private-Network: true",
                "Access-Control-Max-Age: 600",
            ])
            conn.close()
        case ("GET", "/health"):
            Task {
                let engine = await engineName()
                self.respond(conn, "200 OK", origin: origin, json: [
                    "app": "mojioko-mac", "version": appVersion,
                    "available": engine != nil, "engine": engine ?? "",
                ])
                conn.close()
            }
        case ("POST", "/transcribe"):
            guard req.headers["x-mojioko-mac"] == "1" else {
                respond(conn, "403 Forbidden", origin: origin, json: ["error": "許可されていないリクエストです"])
                conn.close()
                return
            }
            receiveAndTranscribe(conn, req, origin: origin)
        default:
            respond(conn, "404 Not Found", origin: origin, json: ["error": "NOT_FOUND"])
            conn.close()
        }
    }

    private func receiveAndTranscribe(_ conn: Connection, _ req: Request, origin: String) {
        func fail(_ status: String, _ message: String) {
            respond(conn, status, origin: origin, json: ["error": message])
            conn.close()
        }
        guard let length = Int(req.headers["content-length"] ?? ""), length > 0 else { return fail("411 Length Required", "音声が空です") }
        guard length <= maxBodyBytes else { return fail("413 Payload Too Large", "ファイルが大きすぎます(4GBまで)") }
        guard gate.enter() else { return fail("409 Conflict", "Macで別の録音を処理中です。終わってからもう一度試してください") }

        let ext = String((req.query["ext"] ?? "").lowercased().filter { $0.isASCII && ($0.isLetter || $0.isNumber) }.prefix(5))
        let lang = req.query["lang"] == "en" ? "en-US" : "ja-JP"
        let tmp = workDir.appendingPathComponent(UUID().uuidString + (ext.isEmpty ? "" : ".\(ext)"))
        let cleanup = { [gate] in
            try? FileManager.default.removeItem(at: tmp)
            gate.leave()
        }

        guard FileManager.default.createFile(atPath: tmp.path, contents: nil, attributes: [.posixPermissions: 0o600]),
              let out = try? FileHandle(forWritingTo: tmp) else {
            cleanup()
            return fail("500 Internal Server Error", "一時ファイルを作れませんでした")
        }
        do {
            var received = min(req.rest.count, length)
            try out.write(contentsOf: req.rest.prefix(length))
            while received < length {
                guard let d = conn.read(min(1 << 20, length - received)) else { throw AppError(message: "受け取りの途中で切れました") }
                try out.write(contentsOf: d)
                received += d.count
            }
            try out.close()
        } catch {
            try? out.close()
            cleanup()
            return fail("500 Internal Server Error", error.localizedDescription)
        }

        let file: AVAudioFile
        do { file = try openAudio(tmp) } catch {
            // 画面側が、ブラウザの中でWAVに変換して送り直す
            cleanup()
            return fail("415 Unsupported Media Type", "この形式はそのままでは読めません")
        }
        let audio = file

        do {
            let head = ["HTTP/1.1 200 OK", "Connection: close", "Cache-Control: no-store", "Content-Type: application/x-ndjson; charset=utf-8",
                        "X-Content-Type-Options: nosniff", "Access-Control-Allow-Origin: \(origin)", "Vary: Origin"]
            try conn.write(Data((head.joined(separator: "\r\n") + "\r\n\r\n").utf8))
        } catch {
            cleanup()
            conn.close()
            return
        }
        let send: @Sendable ([String: Any]) throws -> Void = { obj in
            try conn.write(try JSONSerialization.data(withJSONObject: obj) + Data("\n".utf8))
        }

        let work = Task {
            do {
                try await transcribe(audio, language: lang) { event in
                    switch event {
                    case .modelDownload(let p): try send(["type": "model", "progress": p])
                    case .start(let d): try send(["type": "start", "duration": d])
                    case .segment(let s, let p): try send(["type": "segment", "start": s.start, "end": s.end, "text": s.text, "progress": p])
                    }
                }
                try send(["type": "done"])
            } catch {
                try? send(["type": "error", "message": error.localizedDescription])
            }
            cleanup()
            conn.close()
        }
        // 画面が閉じられたら処理を止める(このスレッドは接続ごとのものなので、待っていてよい)
        while !work.isCancelled && !conn.isClosed {
            if conn.peerClosed() { work.cancel(); break }
            usleep(500_000)
        }
    }
}

// MARK: - 起動

@main struct Main {
    static func main() async {
        var args = Array(CommandLine.arguments.dropFirst())
        var port: UInt16 = 47821
        var origins: Set<String> = ["https://mojioko.vercel.app"]
        var fileArg: String?
        var lang = "ja-JP"
        while !args.isEmpty {
            let a = args.removeFirst()
            switch a {
            case "--version": print(appVersion); return
            case "--port": port = args.isEmpty ? port : UInt16(args.removeFirst()) ?? port
            case "--allow-origin": if !args.isEmpty { origins.insert(args.removeFirst()) }
            case "--lang": if !args.isEmpty { lang = args.removeFirst() }
            case "--file": fileArg = args.isEmpty ? nil : args.removeFirst()
            case "--check":
                print("engine:", await engineName() ?? "なし")
                print("supported:", await SpeechTranscriber.supportedLocales.map { $0.identifier(.bcp47) }.sorted())
                print("installed:", await SpeechTranscriber.installedLocales.map { $0.identifier(.bcp47) }.sorted())
                return
            default: FileHandle.standardError.write(Data("不明な引数: \(a)\n".utf8)); exit(2)
            }
        }
        do {
            if let fileArg {
                // 動作確認用: ファイルを直接文字起こしして表示する
                let audio = try openAudio(URL(fileURLWithPath: fileArg))
                try await transcribe(audio, language: lang) { event in
                    switch event {
                    case .modelDownload(let p): print("model \(Int(p * 100))%")
                    case .start(let d): print("duration \(d)")
                    case .segment(let s, _): print(String(format: "[%.2f-%.2f] ", s.start, s.end) + s.text)
                    }
                }
                return
            }
            let server = try Server(port: port, origins: origins)
            let t = Thread {
                do { try server.run() } catch {
                    FileHandle.standardError.write(Data("\(error.localizedDescription)\n".utf8))
                    exit(1)
                }
            }
            t.start()
            while true { try await Task.sleep(for: .seconds(86400)) }
        } catch {
            FileHandle.standardError.write(Data("\(error.localizedDescription)\n".utf8))
            exit(1)
        }
    }
}
