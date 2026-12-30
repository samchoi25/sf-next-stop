# SF Next Stop

Shows the San Francisco transit stops nearest you and what's coming, sorted by
distance, soonest departure or line. Plain Node (20+), no dependencies.

    npm start        # http://localhost:8080
    npm test

The first start downloads SFMTA's schedule and the city's address list into `data/`,
and draws the map of every stop.
The schedule is rechecked twice a day; addresses refresh on each deploy, or with `npm run data`.

## Live predictions

Without a key the app shows scheduled times and says so. For live ones, get a free
token at https://511.org/open-data/token and copy `.env.example` to `.env` with it.
The key allows 60 requests an hour, so the server makes one citywide request for
predictions every 75 seconds and one for service alerts every 10 minutes at most, shared by
all visitors. Run only one machine per key.

## Walking directions

Walk times offer Apple Maps or Google Maps. Set `GOOGLE_MAPS_EMBED_KEY` to a Google Maps
Platform key to also preview the route in that pop-up. Browsers can see this key, so restrict it to the Maps Embed API and to your
site's address.

## Deploy (Fly.io)

    fly auth login
    fly orgs list
    fly apps create sf-next-stop --org <org>   # not the setlistpicks org
    fly secrets import < .env   # sends the keys without them landing in shell history
    fly deploy --ha=false

Browsers only share location over HTTPS (or localhost). Fly provides HTTPS.

## iPhone app

`ios/` is a native SwiftUI version (iOS 17 or later, no packages). It uses the live site's data service, so it needs no keys and no server of its own. Open `ios/SFNextStop.xcodeproj` in Xcode, or run the tests with:

```
xcodebuild -project ios/SFNextStop.xcodeproj -scheme SFNextStop -destination 'platform=iOS Simulator,name=iPhone 17 Pro' test
```

- `Logic.swift` holds the same rules as `public/logic.js`. Change both together.
- The map is Apple's, with the lines read from the site's `/map.svg` and `mapFrame`.
- To run it on a phone, pick your team under Signing & Capabilities.
