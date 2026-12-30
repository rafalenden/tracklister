//
//  ExtensionMessages.swift
//  Shared by the app and the browser extensions.
//
//  Answers what the web extension asks, however the message got here: from
//  Safari through the app extension, from other browsers through NativeHost.
//

import Foundation

nonisolated enum ExtensionMessages {

    /// What this app understands. The web extension comes from a store and can
    /// be newer than the app: it says so in messages that need more than this.
    static let version = 1

    static func reply(to message: [String: Any]) async -> [String: Any] {
        guard (message["version"] as? NSNumber)?.intValue ?? 1 <= version else {
            return [
                "ok": false, "native": false,
                "error": "This needs a newer version of the Tracklister app. Update it, open it, and try again.",
            ]
        }
        switch message["type"] as? String {
        case "hello":
            return ["ok": true, "version": version]
        case "update":
            return ["ok": true, "update": await UpdateNotice().newerVersion() ?? NSNull()]
        case "openApp":
            return ["ok": await UpdateNotice.openApp()]
        case "identify":
            return await TrackIdentifier.handle(message)
        default:
            return ["ok": false, "error": "Unknown message type."]
        }
    }
}
