import CoreLocation
import Foundation

/// The website's own data service. It's only ever asked about stops, lines and what
/// was typed in the search box, never where you are.
enum API {
    static let base = URL(string: "https://nextbus.sc5.org")!
    private static let perRequest = 40 // the server's limit

    private static func get<T: Decodable>(_ path: String, _ query: [String: String] = [:]) async throws -> T {
        var url = URLComponents(url: base.appending(path: path), resolvingAgainstBaseURL: false)!
        if !query.isEmpty { url.queryItems = query.sorted { $0.key < $1.key }.map { .init(name: $0.key, value: $0.value) } }
        return try await decode(URLRequest(url: url.url!, timeoutInterval: 20))
    }
    private static func decode<T: Decodable>(_ request: URLRequest) async throws -> T {
        let (data, response) = try await URLSession.shared.data(for: request)
        guard (response as? HTTPURLResponse)?.statusCode == 200 else { throw URLError(.badServerResponse) }
        return try JSONDecoder().decode(T.self, from: data)
    }

    static func network() async throws -> Network { try await get("api/stops") }

    /// Departures and alerts for any number of stops, as one answer.
    static func board(_ codes: [String]) async throws -> Board {
        let parts = stride(from: 0, to: codes.count, by: perRequest).map { Array(codes[$0..<min($0 + perRequest, codes.count)]) }
        return try await withThrowingTaskGroup(of: Board.self) { group in
            for part in parts { group.addTask { try await get("api/arrivals", ["stops": part.joined(separator: ",")]) } }
            var all: Board?
            for try await b in group {
                guard var sum = all else { all = b; continue }
                sum.now = max(sum.now, b.now)
                sum.live = sum.live && b.live
                sum.livePending = sum.livePending || b.livePending
                sum.stops.merge(b.stops) { $1 }
                for a in b.alerts {
                    if let i = sum.alerts.firstIndex(where: { $0.id == a.id }) { sum.alerts[i].stops = (sum.alerts[i].stops ?? []) + (a.stops ?? []) } else { sum.alerts.append(a) }
                }
                all = sum
            }
            guard let all else { throw URLError(.badURL) }
            return all
        }
    }

    static func ahead(stop: String, line: Line, first: Arrival) async throws -> [StopAhead] {
        struct Answer: Decodable { let stops: [StopAhead] }
        var q = ["stop": stop, "route": line.route, "dir": String(line.dir), "t": String(Int(first.t))]
        q["trip"] = first.trip
        q["pattern"] = first.pattern.map { String($0) }
        let answer: Answer = try await get("api/ahead", q)
        return answer.stops
    }

    static func lines() async throws -> [LineSummary] {
        struct Answer: Decodable { let lines: [LineSummary] }
        let answer: Answer = try await get("api/lines")
        return answer.lines
    }
    static func line(_ route: String) async throws -> LineDetail { try await get("api/line", ["route": route]) }

    static func alerts() async throws -> (alerts: [ServiceAlert]?, pending: Bool) {
        struct Answer: Decodable { let alerts: [ServiceAlert]?, pending: Bool }
        let answer: Answer = try await get("api/alerts")
        return (answer.alerts, answer.pending)
    }

    /// Sent as a POST so that searches stay out of URLs, and so out of logs.
    static func places(_ query: String) async throws -> [Place] {
        struct Answer: Decodable { let places: [Place] }
        var request = URLRequest(url: base.appending(path: "api/places"), timeoutInterval: 10)
        request.httpMethod = "POST"
        request.httpBody = Data(query.utf8)
        let answer: Answer = try await decode(request)
        return answer.places
    }

    static func routeLines(_ frame: MapFrame) async throws -> [RouteLine] {
        let (data, _) = try await URLSession.shared.data(from: base.appending(path: "map.svg"))
        return RouteLine.parse(String(decoding: data, as: UTF8.self), frame)
    }
}

/// A line's path, taken from the website's map drawing.
struct RouteLine: Identifiable, Sendable {
    let id: Int, color: String, width: Double
    let points: [CLLocationCoordinate2D]

    static func parse(_ svg: String, _ f: MapFrame) -> [RouteLine] {
        svg.matches(of: /<path stroke="#([0-9A-Fa-f]{6})" stroke-width="([\d.]+)" d="([^"]+)"/).enumerated().compactMap { i, m in
            let points = m.output.3.split(whereSeparator: { $0 == "M" || $0 == "L" }).compactMap { pair -> CLLocationCoordinate2D? in
                let xy = pair.split(separator: " ").compactMap { Double($0) }
                guard xy.count == 2 else { return nil }
                return .init(latitude: f.north - xy[1] / (f.perLat * f.height), longitude: f.west + xy[0] / (f.perLon * f.width))
            }
            return points.count > 1 ? RouteLine(id: i, color: String(m.output.1), width: Double(m.output.2) ?? 2, points: points) : nil
        }
    }
}
