import MapKit
import SwiftUI

/// Where a map should be. Moving to the same place again still moves a map someone has dragged.
struct MapTarget: Equatable {
    private(set) var region: MKCoordinateRegion
    private var moves = 0
    init(region: MKCoordinateRegion) { self.region = region }
    mutating func move(to region: MKCoordinateRegion) { self.region = region; moves += 1 }
    static func == (a: Self, b: Self) -> Bool {
        a.moves == b.moves && a.region.center.latitude == b.region.center.latitude && a.region.center.longitude == b.region.center.longitude && a.region.span.latitudeDelta == b.region.span.latitudeDelta
    }
}

/// Every line, and the stops once there's room for them. Tapping picks a stop.
struct StopMap: View {
    @Environment(AppModel.self) private var model
    let target: MapTarget
    /// The stops in the list, drawn larger.
    var listed: [Stop] = []
    var onTap: (Stop) -> Void

    var body: some View {
        let chosen = model.chosen.flatMap { model.stopByCode[$0] }
        MapCanvas(target: target, stops: model.stops, listed: listed, lines: model.routeLines, chosen: chosen, place: model.origin.flatMap { $0.label == nil ? nil : $0 }, you: model.gps, onTap: onTap)
            .accessibilityLabel("Map of stops")
            .overlay(alignment: .topLeading) {
                if let chosen {
                    Text(chosen.name).font(.caption.weight(.semibold)).foregroundStyle(.white).padding(.horizontal, 8).padding(.vertical, 4).background(Color.ink, in: .rect(cornerRadius: 3)).padding(10).allowsHitTesting(false)
                }
            }
    }
}

/// MapKit's own view, for control over which dots sit on top.
private struct MapCanvas: UIViewRepresentable {
    let target: MapTarget
    let stops: [Stop], listed: [Stop], lines: [RouteLine]
    let chosen: Stop?, place: Origin?, you: Origin?
    let onTap: (Stop) -> Void

    func makeCoordinator() -> Coordinator { Coordinator(self) }

    func makeUIView(context: Context) -> MapView {
        let map = MapView()
        let style = MKStandardMapConfiguration(elevationStyle: .flat, emphasisStyle: .muted)
        style.pointOfInterestFilter = .excludingAll
        map.preferredConfiguration = style
        map.isRotateEnabled = false
        map.isPitchEnabled = false
        map.showsCompass = false
        map.delegate = context.coordinator
        map.sized = { [weak map, coordinator = context.coordinator] in if let map { coordinator.place(map) } }
        let double = UITapGestureRecognizer(), tap = UITapGestureRecognizer(target: context.coordinator, action: #selector(Coordinator.tapped))
        double.numberOfTapsRequired = 2
        double.delegate = context.coordinator
        tap.delegate = context.coordinator
        tap.require(toFail: double) // that one zooms
        map.addGestureRecognizer(double)
        map.addGestureRecognizer(tap)
        return map
    }
    func updateUIView(_ map: MapView, context: Context) {
        context.coordinator.canvas = self
        context.coordinator.place(map)
        context.coordinator.draw(map)
    }

    final class MapView: MKMapView {
        var sized: () -> Void = {}
        private var last = CGSize.zero
        override func layoutSubviews() {
            super.layoutSubviews()
            if bounds.size != last { last = bounds.size; sized() }
        }
    }

    enum Kind: Int {
        case small, listed, place, you, chosen
        var look: (size: CGFloat, edge: CGFloat, fill: UIColor, line: UIColor) {
            let ink = UIColor(Color.ink)
            return switch self {
            case .small: (7, 1, .white, ink)
            case .listed: (12, 1.25, .white, ink)
            case .place: (16, 2, ink, .white)
            case .you: (16, 2, UIColor(Color.you), .white)
            case .chosen: (18, 2, UIColor(Color.picked), ink)
            }
        }
    }

    final class Dot: NSObject, MKAnnotation {
        let kind: Kind, coordinate: CLLocationCoordinate2D, title: String?, key: String
        init(_ kind: Kind, _ coordinate: CLLocationCoordinate2D, _ title: String) {
            (self.kind, self.coordinate, self.title) = (kind, coordinate, title)
            key = "\(kind.rawValue) \(coordinate.latitude) \(coordinate.longitude)"
        }
    }
    final class Lines: MKMultiPolyline { var color = UIColor.gray, width: CGFloat = 2 }

    @MainActor
    final class Coordinator: NSObject, MKMapViewDelegate, UIGestureRecognizerDelegate {
        var canvas: MapCanvas
        private var shown: MapTarget?, dots: [String: Dot] = [:], drawn = 0
        private var images: [Kind: UIImage] = [:]
        init(_ canvas: MapCanvas) { self.canvas = canvas }

        func place(_ map: MKMapView) {
            guard map.bounds.height > 0, shown != canvas.target else { return }
            map.setRegion(map.regionThatFits(canvas.target.region), animated: shown != nil)
            shown = canvas.target
        }

        /// Stops only show once zoomed in, so that they can be told apart.
        private func canPick(_ map: MKMapView) -> Bool { map.region.span.latitudeDelta / max(1, map.bounds.height) < 0.000_11 }
        private func small(_ map: MKMapView) -> [Stop] {
            guard canPick(map) else { return [] }
            let r = map.region, h = r.span.latitudeDelta * 0.6, w = r.span.longitudeDelta * 0.6, codes = Set(canvas.listed.map(\.code))
            return canvas.stops.filter { abs($0.lat - r.center.latitude) < h && abs($0.lon - r.center.longitude) < w && !codes.contains($0.code) }
        }

        func draw(_ map: MKMapView) {
            if drawn != canvas.lines.count {
                map.removeOverlays(map.overlays)
                drawn = canvas.lines.count
                for (_, group) in Dictionary(grouping: canvas.lines, by: { "\($0.width) \($0.color)" }).sorted(by: { $0.key < $1.key }) {
                    let lines = Lines(group.map { MKPolyline(coordinates: $0.points, count: $0.points.count) })
                    lines.color = UIColor(Color(hex: group[0].color))
                    lines.width = group[0].width
                    map.addOverlay(lines, level: .aboveRoads)
                }
            }
            var next: [String: Dot] = [:]
            func add(_ kind: Kind, _ at: CLLocationCoordinate2D, _ name: String) { let d = Dot(kind, at, name); next[d.key] = d }
            for s in small(map) { add(.small, s.coordinate, s.name) }
            if canPick(map) { for s in canvas.listed { add(.listed, s.coordinate, s.name) } }
            if let p = canvas.place { add(.place, p.coordinate, p.label ?? "") }
            if let y = canvas.you { add(.you, y.coordinate, "You") }
            if let c = canvas.chosen { add(.chosen, c.coordinate, c.name) }
            map.removeAnnotations(dots.filter { next[$0.key] == nil }.map(\.value))
            map.addAnnotations(next.filter { dots[$0.key] == nil }.map(\.value))
            dots = next.merging(dots.filter { next[$0.key] != nil }) { $1 }
        }

        @objc func tapped(_ tap: UITapGestureRecognizer) {
            guard let map = tap.view as? MKMapView else { return }
            let point = tap.location(in: map)
            guard canPick(map) else {
                return map.setRegion(.init(center: map.convert(point, toCoordinateFrom: map), latitudinalMeters: 2000, longitudinalMeters: 2000), animated: true)
            }
            let hit = Logic.tappedStop(small(map), listed: canvas.listed) { s in
                let p = map.convert(s.coordinate, toPointTo: map)
                return hypot(p.x - point.x, p.y - point.y)
            }
            if let hit { canvas.onTap(hit) }
        }
        func gestureRecognizer(_ a: UIGestureRecognizer, shouldRecognizeSimultaneouslyWith b: UIGestureRecognizer) -> Bool { true }

        func mapView(_ map: MKMapView, regionDidChangeAnimated animated: Bool) { draw(map) }
        func mapView(_ map: MKMapView, rendererFor overlay: any MKOverlay) -> MKOverlayRenderer {
            guard let lines = overlay as? Lines else { return MKOverlayRenderer(overlay: overlay) }
            let r = MKMultiPolylineRenderer(multiPolyline: lines)
            (r.strokeColor, r.lineWidth, r.lineCap, r.lineJoin) = (lines.color, lines.width, .round, .round)
            return r
        }
        func mapView(_ map: MKMapView, viewFor annotation: any MKAnnotation) -> MKAnnotationView? {
            guard let dot = annotation as? Dot else { return nil }
            let id = "dot \(dot.kind.rawValue)"
            let view = map.dequeueReusableAnnotationView(withIdentifier: id) ?? MKAnnotationView(annotation: dot, reuseIdentifier: id)
            view.annotation = dot
            view.image = image(dot.kind)
            view.displayPriority = .required
            view.zPriority = .init(Float(dot.kind.rawValue * 200 + 100))
            view.isEnabled = false // taps are handled above
            view.accessibilityLabel = dot.title
            return view
        }
        private func image(_ kind: Kind) -> UIImage {
            if let done = images[kind] { return done }
            let (size, edge, fill, line) = kind.look
            let made = UIGraphicsImageRenderer(size: .init(width: size, height: size)).image { _ in
                let circle = UIBezierPath(ovalIn: CGRect(x: 0, y: 0, width: size, height: size).insetBy(dx: edge / 2, dy: edge / 2))
                circle.lineWidth = edge
                fill.withAlphaComponent(kind == .small ? 1 : 0.85).setFill()
                line.setStroke()
                circle.fill()
                circle.stroke()
            }
            images[kind] = made
            return made
        }
    }
}

extension MKCoordinateRegion {
    /// Everything within `radius` metres, with a little to spare.
    static func around(_ center: CLLocationCoordinate2D, radius: Double) -> MKCoordinateRegion {
        .init(center: center, latitudinalMeters: radius * 2.24, longitudinalMeters: radius * 2.24)
    }
}

/// Opens around a stop, or where you're looking, as far out as the chosen distance.
struct FullMapView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    let stop: Stop?
    private static let city = MKCoordinateRegion(center: .init(latitude: 37.758, longitude: -122.443), latitudinalMeters: 16_500, longitudinalMeters: 13_500)
    @State private var target: MapTarget?

    private var start: MKCoordinateRegion {
        guard let center = stop?.coordinate ?? model.origin?.coordinate else { return Self.city }
        return .around(center, radius: model.radius)
    }

    var body: some View {
        VStack(spacing: 0) {
            HStack {
                VStack(alignment: .leading, spacing: 1) {
                    Text("All stops and lines").font(.headline).accessibilityAddTraits(.isHeader)
                    Text("Tap a stop to see departures there.").font(.footnote).foregroundStyle(Color.soft)
                }
                Spacer()
                Button { dismiss() } label: { Image(systemName: "xmark").font(.body.weight(.bold)).frame(width: 44, height: 44).contentShape(.rect) }.accessibilityLabel("Close")
            }.foregroundStyle(Color.ink).padding(.leading, 16).padding(.trailing, 6).padding(.vertical, 6).background(Color.cardHead)
            Rule()
            StopMap(target: target ?? MapTarget(region: start), listed: model.nearbyRows.map(\.stop)) { model.pick($0) }
                .ignoresSafeArea(edges: .bottom)
                .overlay(alignment: .bottom) { Button("Whole city") { var t = target ?? MapTarget(region: start); t.move(to: Self.city); target = t }.buttonStyle(BoxButton()).padding(.bottom, 12) }
        }
        .onAppear { target = MapTarget(region: start) } // where it opens, even if you walk on
    }
}
