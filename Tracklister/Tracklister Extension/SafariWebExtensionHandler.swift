//
//  SafariWebExtensionHandler.swift
//  Tracklister Extension
//
//  Receives messages sent with browser.runtime.sendNativeMessage and answers
//  each one with the Shazam match for the requested slice of audio.
//

import SafariServices

class SafariWebExtensionHandler: NSObject, NSExtensionRequestHandling {

    func beginRequest(with context: NSExtensionContext) {
        let request = context.inputItems.first as? NSExtensionItem
        let message = request?.userInfo?[SFExtensionMessageKey] as? [String: Any] ?? [:]

        Task {
            let reply: [String: Any]
            if message["type"] as? String == "identify" {
                reply = await TrackIdentifier.handle(message)
            } else {
                reply = ["ok": false, "error": "Unknown message type."]
            }
            let response = NSExtensionItem()
            response.userInfo = [SFExtensionMessageKey: reply]
            context.completeRequest(returningItems: [response], completionHandler: nil)
        }
    }

}
