//
//  SafariWebExtensionHandler.swift
//  Tracklister Extension
//
//  Receives messages sent with browser.runtime.sendNativeMessage and answers
//  each one, mostly with the Shazam match for a slice of audio.
//

import SafariServices

class SafariWebExtensionHandler: NSObject, NSExtensionRequestHandling {

    func beginRequest(with context: NSExtensionContext) {
        let request = context.inputItems.first as? NSExtensionItem
        let message = request?.userInfo?[SFExtensionMessageKey] as? [String: Any] ?? [:]

        Task {
            let reply = await ExtensionMessages.reply(to: message)
            let response = NSExtensionItem()
            response.userInfo = [SFExtensionMessageKey: reply]
            context.completeRequest(returningItems: [response], completionHandler: nil)
        }
    }

}
