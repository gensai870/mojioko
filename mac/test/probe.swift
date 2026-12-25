// 仮想マシンや古いmacOSでも使える認識エンジンがあるかの確認
import AVFoundation
import Speech
@main struct P {
    static func main() async throws {
        print("SpeechTranscriber:", SpeechTranscriber.isAvailable)
        let d = await DictationTranscriber.supportedLocales.map { $0.identifier(.bcp47) }
        print("DictationTranscriber locales:", d.count, d.contains("ja-JP"))
        let r = SFSpeechRecognizer(locale: Locale(identifier: "ja-JP"))
        print("SFSpeechRecognizer ja on-device:", r?.supportsOnDeviceRecognition as Any, "available:", r?.isAvailable as Any)
        guard d.contains("ja-JP") else { return }
        let t = DictationTranscriber(locale: Locale(identifier: "ja-JP"), preset: .timeIndexedLongDictation)
        if let req = try await AssetInventory.assetInstallationRequest(supporting: [t]) { try await req.downloadAndInstall(); print("asset installed") }
        let a = SpeechAnalyzer(modules: [t])
        let f = try AVAudioFile(forReading: URL(fileURLWithPath: CommandLine.arguments[1]))
        let c = Task { for try await x in t.results { print(x.range.start.seconds, x.range.end.seconds, String(x.text.characters)) } }
        if let last = try await a.analyzeSequence(from: f) { try await a.finalizeAndFinish(through: last) }
        try await c.value
        print("dictation ok")
    }
}
