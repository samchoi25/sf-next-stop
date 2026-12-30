import Foundation
import Testing
@testable import SFNextStop

private let here = Origin(lat: 37.7650, lon: -122.4197)
private func stop(_ code: String, _ name: String = "A St & B St", north: Double = 0, serves: [String] = []) -> Stop {
    Stop(code: code, name: name, lat: here.lat + north / 111_195, lon: here.lon, serves: serves)
}
private func line(_ route: String, _ dir: Int, _ minutes: Double...) -> Line {
    Line(route: route, dir: dir, times: minutes.map { Arrival(t: $0 * 60_000, live: true) })
}
private func row(_ s: Stop, _ lines: Line...) -> StopRow { StopRow(stop: s, dist: Logic.metres(here, s), lines: lines) }

struct LogicTests {
    @Test func distances() {
        #expect(abs(Logic.metres(here, stop("1", north: 500)) - 500) < 2)
        #expect(Logic.distanceText(30) == "100 ft")
        #expect(Logic.distanceText(1609.344) == "1.0 mi")
        #expect(Logic.walkMinutes(400) == 6)
        #expect(Logic.minutes(until: 119_000, now: 0) == 1)
    }

    @Test func nearbyIsSortedAndLimited() {
        let stops = [stop("far", north: 900), stop("b", north: 200), stop("a", north: 100)]
        #expect(Logic.nearby(stops, here, radius: 400).map(\.stop.code) == ["a", "b"])
        #expect(Logic.nearby(stops, here, radius: 1600, max: 1).map(\.stop.code) == ["a"])
    }

    @Test func departedBusesDropOut() {
        let up = Logic.upcoming([line("22", 0, 0, 9), line("14", 1, 5), line("9", 0, 0)], now: 60_000)
        #expect(up.map(\.route) == ["14", "22"])
        #expect(up[1].times.count == 1)
    }

    @Test func closestStopPerLine() {
        let near = row(stop("near", north: 50), line("14", 1, 9)), far = row(stop("far", north: 90), line("14", 1, 2), line("49", 1, 3))
        let rows = Logic.closestStops([far, near])
        #expect(rows.map(\.stop.code) == ["near", "far"])
        #expect(rows[1].lines.map(\.route) == ["49"])
        let byLine = Logic.closestByLine([row(stop("x"), line("14R", 0, 1), line("14", 0, 1), line("5", 0, 1), line("14", 1, 1))]) { $0 }
        #expect(byLine.map { $0.lines[0].serviceKey } == ["5|0", "14|1", "14|0", "14R|0"])
        #expect(Set(byLine.map(\.id)).count == 4)
        let due = Logic.closestByLine([row(stop("a"), line("14", 1, 9), line("14", 0, 3), line("9", 0, 5))]) { $0 }
        #expect(Logic.sortSoonest(due).map { $0.lines[0].serviceKey } == ["14|0", "9|0", "14|1"])
        #expect(Logic.lineCards(byLine).map { "\($0.route) \($0.rows.count)" } == ["5 1", "14 2", "14R 1"])
    }

    @Test func soonestPutsQuietStopsLast() {
        #expect(Logic.sortSoonest([row(stop("quiet")), row(stop("b"), line("1", 0, 8)), row(stop("a"), line("1", 0, 2))]).map(\.stop.code) == ["a", "b", "quiet"])
    }

    @Test func searching() {
        let stops = [stop("13293", "16th St & Mission St"), stop("15551", "Mission St & 16th St"), stop("1", "Church St & 24th St")]
        #expect(Logic.searchStops(stops, "16th & miss").count == 2)
        #expect(Logic.searchStops(stops, "15551").map(\.code) == ["15551"])
        #expect(Logic.searchStops(stops, " & ").isEmpty)
        let corner = Place(kind: "Corner", name: "Mission St & 16th St", lat: 0, lon: 0), address = Place(kind: "Address", name: "2300 Mission St", lat: 0, lon: 0)
        #expect(Logic.mergeMatches("16th & mission", stops, [corner]).allSatisfy { $0.kind == "Stop" })
        #expect(Logic.mergeMatches("2300 mission", stops, [address]).first?.kind == "Address")
    }

    @Test func names() {
        #expect(Logic.lineName("O'SHAUGHNESSY-18TH ST") == "O'Shaughnessy-18th St")
        #expect(Logic.lineName("MCALLISTER BART") == "McAllister BART")
        let lines = [("N", 0), ("14R", 3), ("14", 3), ("5", 3), ("PH", 5)].map { LineSummary(id: $0.0, name: $0.0, long: "X", type: $0.1, running: true) }
        #expect(Logic.groupLines(lines).map { $0.lines.map(\.name) } == [["N"], ["PH"], ["14R"], ["5", "14"]])
    }

    @Test func favoriteStopsKeepTheirOrder() {
        let stops = ["a": stop("a"), "b": stop("b")], due = ["a": [line("14", 1, 3), line("49", 1, 4)], "b": [line("22", 0, 1)]]
        let rows = Logic.favoriteStops(["b", "a|14|1", "a|9|0", "gone", "line:N"], stop: { stops[$0] }, linesAt: { due[$0] })
        #expect(rows.map(\.stop.code) == ["b", "a"])
        #expect(rows[0].whole)
        #expect(rows[1].lines.map(\.route) == ["14"])
        #expect(rows[1].idle.map(\.route) == ["9"])
    }

    @Test func favoriteLinesUseTheClosestStopWithService() {
        let stops = [stop("near", north: 50, serves: ["14|1"]), stop("next", north: 150, serves: ["14|1", "14|0"])]
        let due = ["near": [], "next": [line("14", 1, 4)]]
        let rows = Logic.favoriteLines(["line:14"], stops, here) { due[$0] }
        #expect(rows.map(\.stop.code) == ["next", "next"])
        #expect(rows[0].lines.count == 1)
        #expect(rows[1].idle.first?.dir == 0)
        #expect(Logic.favoriteLines(["line:14"], stops, here) { _ in nil }.isEmpty)
    }
    @Test func suggestsTheClosestLinesAndStops() {
        let stops = [stop("c", north: 300, serves: ["22|0", "9|1"]), stop("a", north: 100, serves: ["14|1", "14|0"]), stop("b", north: 200, serves: ["14|1", "49|1"]), stop("away", north: 9000, serves: ["N|0"])]
        #expect(Logic.suggestions(stops, here, [], count: 2) == ["line:14", "line:49", "line:22", "line:9", "a", "b"])
        #expect(Logic.suggestions(stops, here, ["line:14", "a", "b|14|1"], count: 2) == ["line:49", "line:22", "line:9", "b", "c"])
        let cards = [LineCard(route: "1", rows: [StopRow(stop: stops[0])])] + ["2", "3", "4"].map { LineCard(route: $0, rows: [row(stops[0], line($0, 1, 4))]) }
        #expect(Logic.runningCards(cards, count: 2).map(\.route) == ["2", "3"])
    }
    @Test func favoriteCardsJoinWholeLinesAndLinesAtAStop() {
        let stops = [stop("near", north: 50, serves: ["14|1", "9|0"]), stop("far", north: 900, serves: ["14|1"])]
        let due = ["near": [line("14", 1, 4)], "far": [line("14", 1, 9)]]
        let show = { (origin: Origin?) in
            Logic.favoriteCards(["near", "far|14|1", "near|9|0", "line:14", "near|14|1"], stops, origin) { due[$0] }
                .map { c in c.route + c.rows.map { " \($0.stop.code)\($0.starredHere ? "*" : "")" }.joined() }
        }
        #expect(show(here) == ["14 far* near*", "9 near*"])
        #expect(show(nil) == ["14 far* near*", "9 near*"])
        #expect(Logic.favoriteCards(["line:14"], stops, here) { due[$0] }.map { $0.rows.map(\.starredHere) } == [[false]])
    }

    @Test func alertsOnlyForWhatIsListed() {
        let rows = [row(stop("a"), line("14", 1, 1))]
        func alert(_ routes: [String], _ stops: [String], wide: Bool) -> ServiceAlert { .init(id: "x", text: "", detail: "", routes: routes, stops: stops, wide: wide) }
        #expect(Logic.wideAlerts([alert(["F"], [], wide: true), alert(["F"], ["a"], wide: true), alert(["14"], ["z"], wide: true)], for: rows).isEmpty)
        #expect(Logic.wideAlerts([alert(["14"], [], wide: true), alert(["14"], ["a"], wide: true)], for: rows).count == 2)
        #expect(Logic.stopAlerts([alert(["14"], ["a"], wide: false), alert(["14"], ["b"], wide: false)], at: rows[0]).count == 1)
    }

    @Test func tapsPreferListedStops() {
        let stops = [stop("a"), stop("b")]
        #expect(Logic.tappedStop(stops) { $0.code == "a" ? 12 : 2 }?.code == "b")
        #expect(Logic.tappedStop(stops) { $0.code == "a" ? 20 : 28 }?.code == "a")
        #expect(Logic.tappedStop(stops) { _ in 40 } == nil)
    }

    @Test func directionsOnlyShareASearchedStart() {
        #expect(!Logic.walkingURLs(from: here, to: stop("a")).apple.absoluteString.contains("saddr"))
        let searched = Origin(lat: 37.76, lon: -122.42, label: "2300 Mission St")
        #expect(Logic.walkingURLs(from: searched, to: stop("a")).google.absoluteString.contains("origin=37.76"))
    }

    @Test func readsTheStopListAndTheMap() throws {
        let json = #"{"stops":[["14015","Clay St & Drumm St",37.79,-122.39,[0,2]]],"lines":["1|0","1|1","N|0"],"routes":{"N":{"name":"N","long":"JUDAH","type":0,"color":"005B95","text":"FFFFFF"}},"mapFrame":{"west":-122.5,"north":37.8,"perLon":5,"perLat":10,"width":1000,"height":1000}}"#
        let n = try JSONDecoder().decode(Network.self, from: Data(json.utf8))
        #expect(n.stops[0].serves == ["1|0", "N|0"])
        let lines = RouteLine.parse(##"<path class="r" d="M1 1L2 2"/><path stroke="#005B95" stroke-width="4" d="M0 0L500 100"/>"##, try #require(n.mapFrame))
        #expect(lines.count == 1)
        #expect(abs(lines[0].points[1].longitude - -122.4) < 1e-9)
        #expect(abs(lines[0].points[1].latitude - 37.79) < 1e-9)
    }
}
