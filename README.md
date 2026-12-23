# tampermonkeyScripts

Userscripts for the Path of Exile 2 trade site (`pathofexile2.com/trade`). Open a link with Tampermonkey installed to
install the script:

- [PoE2 Trade Bucket](https://raw.githubusercontent.com/classOlek/tampermonkeyScripts/main/poeScripts/poe2-trade-bucket.user.js): many live searches in one list
- [Auto-teleport sniper](https://raw.githubusercontent.com/classOlek/tampermonkeyScripts/main/poeScripts/poe2-auto-tp-sniper.user.js): auto-teleport for the site's own live search
- [Trade helper](https://raw.githubusercontent.com/classOlek/tampermonkeyScripts/main/poeScripts/poe2-trade-helper.user.js): seller panel and corruption filter

Installed scripts update themselves from `main`. An update is only picked up when `@version` in the script goes up; the
sniper and the bucket also have a `VERSION` constant to change with it.
