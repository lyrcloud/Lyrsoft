import Capacitor
import Contacts
import UIKit

/// Lyr Chat's own bridge view controller, so the app's LyrApp plugin is registered with Capacitor.
class MainViewController: CAPBridgeViewController {
    override open func capacitorDidLoad() {
        bridge?.registerPluginInstance(LyrAppPlugin())
    }
}

/// The iPhone side of the LyrApp plugin (Android: LyrAppPlugin.java). It tells lyrsoft.com/chat/ what this
/// build can do; the web app turns a feature on only when info() reports it. So far that's contacts:
/// readContacts asks once for access and returns the address book as
/// { contacts: [{ name: [], tel: [], email: [], address: [{ addressLine: [] }] }] }, the same shape as
/// the web Contact Picker and the Android app. Native sounds, call audio and push stay off here
/// (Firebase/APNs isn't set up for iOS), so the web versions are used.
@objc(LyrAppPlugin)
public class LyrAppPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "LyrAppPlugin"
    public let jsName = "LyrApp"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "info", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "readContacts", returnType: CAPPluginReturnPromise),
    ]

    @objc func info(_ call: CAPPluginCall) {
        let version = Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String ?? ""
        call.resolve(["firebase": false, "version": version, "platform": "ios", "contacts": true])
    }

    @objc func readContacts(_ call: CAPPluginCall) {
        let store = CNContactStore()
        let status = CNContactStore.authorizationStatus(for: .contacts)
        if status == .denied || status == .restricted {
            call.reject("Contacts permission denied")
            return
        }
        store.requestAccess(for: .contacts) { granted, _ in
            guard granted else {
                call.reject("Contacts permission denied")
                return
            }
            DispatchQueue.global(qos: .userInitiated).async {
                self.readAll(store, call)
            }
        }
    }

    private func readAll(_ store: CNContactStore, _ call: CAPPluginCall) {
        let keys: [CNKeyDescriptor] = [
            CNContactFormatter.descriptorForRequiredKeys(for: .fullName),
            CNContactOrganizationNameKey as CNKeyDescriptor,
            CNContactPhoneNumbersKey as CNKeyDescriptor,
            CNContactEmailAddressesKey as CNKeyDescriptor,
            CNContactPostalAddressesKey as CNKeyDescriptor,
        ]
        let request = CNContactFetchRequest(keysToFetch: keys)
        request.sortOrder = .userDefault
        var list: [[String: Any]] = []
        do {
            try store.enumerateContacts(with: request) { contact, _ in
                let tel = contact.phoneNumbers.map { $0.value.stringValue }.filter { !$0.isEmpty }
                let email = contact.emailAddresses.map { String($0.value) }.filter { !$0.isEmpty }
                if tel.isEmpty && email.isEmpty { return }
                var entry: [String: Any] = ["tel": tel, "email": email]
                let name = CNContactFormatter.string(from: contact, style: .fullName) ?? contact.organizationName
                if !name.isEmpty { entry["name"] = [name] }
                let addresses = contact.postalAddresses.map { postal -> [String: Any] in
                    let line = CNPostalAddressFormatter.string(from: postal.value, style: .mailingAddress).replacingOccurrences(of: "\n", with: ", ")
                    return ["addressLine": [line]]
                }
                if !addresses.isEmpty { entry["address"] = addresses }
                list.append(entry)
            }
        } catch {
            call.reject("Couldn't read your contacts: \(error.localizedDescription)")
            return
        }
        call.resolve(["contacts": list])
    }
}
