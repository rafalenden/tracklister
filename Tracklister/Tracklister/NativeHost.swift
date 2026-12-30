//
//  NativeHost.swift
//  Tracklister
//
//  Answers the web extension in Chrome, Firefox and browsers based on them. Such
//  a browser starts the app itself ("native messaging"), sends messages to its
//  standard input and reads the replies from its standard output. Each is JSON
//  after its length in bytes, as a 32-bit number.
//

import Foundation

nonisolated enum NativeHost {

    /// What the web extension calls the app. Its file in the browser's folder
    /// has this name too.
    static let name = "com.enden.tracklister"

    /// The extension that a browser has started the app for, or nil if the app
    /// was started in any other way.
    static func caller(in arguments: [String]) -> String? {
        let given = Array(arguments.dropFirst())
        guard let first = given.first else { return nil }
        if first.hasPrefix("chrome-extension://") { return first }
        // Firefox gives the path of the file, and then the id of the extension.
        return first.hasSuffix("/\(name).json") ? given.dropFirst().first ?? "" : nil
    }

    #if BROWSER_SUPPORT
    /// Far more than the largest slice of audio that is accepted.
    private static let largestMessage = 16_000_000
    /// Browsers refuse longer replies.
    private static let largestReply = 1_000_000
    /// Messages that are worked on at once. More are left with the browser.
    private static let mostAtOnce = 16

    /// Answers messages until the browser lets go of the app.
    static func run(for caller: String) -> Never {
        // The browser has checked this as well, against the file in its folder.
        guard Browser.callers.contains(caller) else { exit(EXIT_FAILURE) }
        ExtensionReports().noteCaller()
        serve()
    }

    private static func serve() -> Never {
        // Nothing but replies may go out there, whatever the system's frameworks print.
        let output = FileHandle(fileDescriptor: dup(STDOUT_FILENO))
        dup2(STDERR_FILENO, STDOUT_FILENO)
        // A browser that is gone is noticed by the end of the input.
        signal(SIGPIPE, SIG_IGN)
        TrackIdentifier.removeLeftovers()

        let replies = DispatchQueue(label: "Replies")
        let places = DispatchSemaphore(value: mostAtOnce)
        // Reading blocks its thread, so it has one of its own.
        Thread.detachNewThread {
            // A pool for each message, or all of them would stay in memory until the end.
            while let message = autoreleasepool(invoking: { nextMessage(from: .standardInput) }) {
                places.wait()
                Task.detached(priority: .userInitiated) {
                    let reply = framed(await answer(to: message))
                    replies.async {
                        try? output.write(contentsOf: reply)
                        places.signal()
                    }
                }
            }
            exit(EXIT_SUCCESS)
        }
        dispatchMain()
    }

    /// The next message, or nil when there are no more, or none that can be read:
    /// after a wrong length there is no telling where the following one starts.
    static func nextMessage(from input: FileHandle) -> Data? {
        func read(_ count: Int) -> Data? {
            var data = Data()
            while data.count < count {
                guard let more = try? input.read(upToCount: count - data.count), !more.isEmpty else { return nil }
                data.append(more)
            }
            return data
        }
        guard let head = read(MemoryLayout<UInt32>.size) else { return nil }
        let length = Int(head.withUnsafeBytes { $0.loadUnaligned(as: UInt32.self) })
        guard (1...largestMessage).contains(length) else { return nil }
        return read(length)
    }

    static func framed(_ reply: Data) -> Data {
        withUnsafeBytes(of: UInt32(reply.count)) { Data($0) } + reply
    }

    /// The reply to one message. It has the message's id, because replies are not
    /// given in the order of the messages.
    static func answer(to message: Data) async -> Data {
        let content = (try? JSONSerialization.jsonObject(with: message)) as? [String: Any] ?? [:]
        let id = (content["id"] as? NSNumber)?.intValue ?? 0
        var reply = await ExtensionMessages.reply(to: content)
        reply["id"] = id
        // What JSON cannot express, such as an infinite number, would end the app.
        if JSONSerialization.isValidJSONObject(reply), let data = try? JSONSerialization.data(withJSONObject: reply),
           data.count <= largestReply {
            return data
        }
        return Data(#"{"id":\#(id),"ok":false,"error":"The reply could not be sent to the browser."}"#.utf8)
    }
    #endif
}
