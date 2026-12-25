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
        try emit(.modelDownload(0))
        let reporter = Task {
            while !Task.isCancelled {
                try? await Task.sleep(for: .seconds(1))
                try? emit(.modelDownload(progress.fractionCompleted))
            }
        }
        defer { reporter.cancel() }
        try await request.downloadAndInstall()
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

