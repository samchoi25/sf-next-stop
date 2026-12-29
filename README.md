# SF Next Stop

Shows the San Francisco transit stops nearest you and what's coming, sorted by
distance, soonest departure or stop name. Plain Node (20+), no dependencies.

    npm start        # http://localhost:8080
    npm test

The first start downloads SFMTA's schedule into `data/`; it is rechecked twice a day.

## Live predictions

Without a key the app shows scheduled times and says so. For live ones, get a free
token at https://511.org/open-data/token and copy `.env.example` to `.env` with it.
The key allows 60 requests an hour, so the server makes one citywide request every
65 seconds at most, shared by all visitors. Run only one machine per key.

## Deploy (Fly.io)

    fly auth login
    fly orgs list
    fly apps create sf-next-stop --org <org>   # not the setlistpicks org
    fly secrets import < .env   # sends API_511_KEY without it landing in shell history
    fly deploy --ha=false

Browsers only share location over HTTPS (or localhost). Fly provides HTTPS.
