import SwiftUI

@main
struct SFNextStopApp: App {
    @State private var model = AppModel()
    @Environment(\.scenePhase) private var phase

    var body: some Scene {
        WindowGroup {
            RootView()
                .environment(model)
                .tint(.link)
                .task(id: phase == .active) { if phase == .active { await model.run() } }
        }
    }
}

struct RootView: View {
    @Environment(AppModel.self) private var model
    var body: some View {
        @Bindable var model = model
        TabView(selection: $model.tab) {
            NearbyView().tabItem { Label("Nearby", systemImage: "location") }.tag(AppModel.Tab.nearby)
            FavoritesView().tabItem { Label("Favorites", systemImage: "star") }.tag(AppModel.Tab.favorites)
            LinesView().tabItem { Label("Lines", systemImage: "bus") }.tag(AppModel.Tab.lines)
            AlertsView().tabItem { Label("Alerts", systemImage: "exclamationmark.triangle") }.tag(AppModel.Tab.alerts)
        }
        .tint(.ink)
        .fullScreenCover(item: $model.map) { FullMapView(stop: $0.stop) }
    }
}
