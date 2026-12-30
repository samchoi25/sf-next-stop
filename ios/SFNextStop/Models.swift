import CoreLocation
import Foundation

struct Stop: Hashable, Identifiable, Sendable {
    let code: String, name: String
    let lat: Double, lon: Double
    /// The lines that stop here, as "route|direction".
    var serves: [String] = []

    var id: String { code }
    var coordinate: CLLocationCoordinate2D { .init(latitude: lat, longitude: lon) }
}

struct Route: Decodable, Hashable, Sendable {
    let name: String, long: String
    var type: Int? = nil
    var color = "444444", text = "FFFFFF"
}

/// Where stops are measured from. `label` is nil for your own location.
struct Origin: Equatable, Sendable {
    let lat: Double, lon: Double
    var label: String?
    var coordinate: CLLocationCoordinate2D { .init(latitude: lat, longitude: lon) }
}

struct Arrival: Decodable, Hashable, Sendable {
    let t: Double // milliseconds since 1970, by the server's clock
    let live: Bool
    var dest: String? = nil
    var trip: String? = nil
    var pattern: Int? = nil
    /// Tells one vehicle from the next, to know when a followed one has left.
    var vehicle: String { trip.map { "live \($0)" } ?? "\(pattern ?? -1) \(t)" }
}

struct Line: Decodable, Hashable, Sendable {
    let route: String, dir: Int
    var times: [Arrival] = []
    var serviceKey: String { "\(route)|\(dir)" }
}

struct ServiceAlert: Decodable, Hashable, Identifiable, Sendable {
    let id: String, text: String, detail: String
    let routes: [String]
    var stops: [String]? = nil
    var wide: Bool? = nil
    var general: Bool? = nil
}

struct Board: Decodable, Sendable {
    var now: Double, live: Bool, livePending: Bool
    var stops: [String: [Line]]
    var alerts: [ServiceAlert]
}

struct StopAhead: Decodable, Hashable, Sendable {
    let code: String, name: String
    let lat: Double, lon: Double, t: Double, live: Bool
}

struct LineSummary: Decodable, Hashable, Identifiable, Sendable {
    let id: String, name: String, long: String, type: Int, running: Bool
}

struct LineDetail: Decodable, Sendable {
    struct Direction: Decodable, Hashable, Sendable { let dir: Int, dest: String, stops: [LineStop] }
    struct LineStop: Decodable, Hashable, Sendable {
        let code: String, name: String
        let lat: Double, lon: Double
        let t: Double?, live: Bool?
    }
    let now: Double, directions: [Direction], alerts: [ServiceAlert]
}

struct Place: Decodable, Hashable, Sendable { let kind: String, name: String, lat: Double, lon: Double }

/// How the website's map image lines up with the ground, to put its lines on ours.
struct MapFrame: Decodable, Sendable { let west: Double, north: Double, perLon: Double, perLat: Double, width: Double, height: Double }

struct Network: Decodable, Sendable {
    let stops: [Stop], routes: [String: Route], mapFrame: MapFrame?

    private enum Keys: CodingKey { case stops, lines, routes, mapFrame }
    /// Each stop is sent as [code, name, lat, lon, [indexes into lines]].
    private struct Packed: Decodable {
        let code: String, name: String, lat: Double, lon: Double, serves: [Int]
        init(from decoder: Decoder) throws {
            var c = try decoder.unkeyedContainer()
            code = try c.decode(String.self); name = try c.decode(String.self)
            lat = try c.decode(Double.self); lon = try c.decode(Double.self)
            serves = c.isAtEnd ? [] : try c.decode([Int].self)
        }
    }
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: Keys.self)
        let lines = try c.decode([String].self, forKey: .lines)
        stops = try c.decode([Packed].self, forKey: .stops).map { s in
            Stop(code: s.code, name: s.name.split(separator: " ").joined(separator: " "), lat: s.lat, lon: s.lon, serves: s.serves.filter(lines.indices.contains).map { lines[$0] })
        }
        routes = try c.decode([String: Route].self, forKey: .routes)
        mapFrame = try c.decodeIfPresent(MapFrame.self, forKey: .mapFrame)
    }
}
