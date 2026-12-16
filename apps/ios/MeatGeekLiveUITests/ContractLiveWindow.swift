import Foundation

/// #957: the contract's Live window (`components.schemas.LiveWindowIntervals`,
/// #955), read from the app's bundled spec
/// (apps/ios/MeatGeekKit/Sources/MeatGeekAPI/openapi.yaml). This target links
/// neither MeatGeekKit nor MeatGeekAPI, so it reads the file from the checkout
/// by path, as a simulator test can, rather than keep its own copy of the
/// number.
enum ContractLiveWindow {
    static let bundledSpec: URL = {
        var root = URL(fileURLWithPath: #filePath)
        // ContractLiveWindow.swift, MeatGeekLiveUITests.
        for _ in 0..<2 { root.deleteLastPathComponent() }
        return root.appendingPathComponent("MeatGeekKit/Sources/MeatGeekAPI/openapi.yaml")
    }()

    /// The window in reading intervals; nil when the spec does not read or
    /// has no single value for it.
    static func intervals() -> Int? {
        (try? String(contentsOf: bundledSpec, encoding: .utf8)).flatMap { intervals(in: $0) }
    }

    /// The one item of the `enum:` list under the `LiveWindowIntervals:`
    /// schema, before the next key at the schema's own indent.
    static func intervals(in spec: String) -> Int? {
        let lines = spec.components(separatedBy: "\n")
        guard let start = lines.firstIndex(where: { $0.trimmingCharacters(in: .whitespaces) == "LiveWindowIntervals:" })
        else { return nil }
        let indent = lines[start].prefix { $0 == " " }.count
        var inEnum = false
        var values: [Int] = []
        for line in lines[(start + 1)...] {
            let trimmed = line.trimmingCharacters(in: .whitespaces)
            if trimmed.isEmpty { continue }
            let lineIndent = line.prefix { $0 == " " }.count
            if lineIndent <= indent { break }
            if trimmed == "enum:" {
                inEnum = true
            } else if inEnum, trimmed.hasPrefix("- ") {
                guard let value = Int(trimmed.dropFirst(2).trimmingCharacters(in: .whitespaces)) else { return nil }
                values.append(value)
            } else {
                inEnum = false
            }
        }
        return values.count == 1 ? values[0] : nil
    }
}
