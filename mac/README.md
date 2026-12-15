<div dir="rtl">

# פאץ' RTL ל־Claude Desktop — גרסת macOS

כל התכונות של [claude-desktop-rtl-patch](https://github.com/shraga100/claude-desktop-rtl-patch) המקורי (Windows), גם במק — עם **אותו קוד בדיוק**: ה־payloads נקראים ישירות מתוך `patch.ps1` החתום של המקורי, אחרי אימות החתימה שלו. כל מיזוג מהמקורי מביא את התיקונים החדשים גם למק, בלי שלב בנייה.

## התקנה

בטרמינל:

</div>

```bash
curl -fsSL https://raw.githubusercontent.com/Y-PLONI/claude-desktop-rtl-patch/mac-support/mac/install.sh | bash
```

<div dir="rtl">

נפתח חלון התיקון — אותו חלון כמו במקורי (בעברית אם המק בעברית, עם מעבר לאנגלית), בחלון macOS רגיל. השאירו את ברירות המחדל ולחצו **"החלת התיקון"**. היומן מוצג בחלון בזמן אמת.

מעדיפים תפריט טקסט? הוסיפו `--console` (בטרמינל של מק עברית מוצגת הפוכה, ולכן התפריט הזה באנגלית כברירת מחדל; `L` מחליף שפה).

**דרישות:** macOS על Apple Silicon או Intel, Claude Desktop ב־`/Applications`, ו־[Node.js](https://nodejs.org) 18 ומעלה (`brew install node`). אין צורך ב־Xcode וגם לא ב־sudo.

### הפעלה ראשונה

- כברירת מחדל נוצר **עותק נפרד**: `~/Applications/Claude-RTL.app` (עם תג RTL באייקון). `/Applications/Claude.app` המקורי לא משתנה. גרור את Claude RTL ל־Dock במקום המקורי.
- שני העותקים חולקים את אותם נתונים (חשבון, שיחות), ולכן לא יכולים לרוץ יחד — המתקין מציע לסגור את המקורי.
- macOS ישאל פעם אחת את סיסמת המק כדי לאפשר גישה ל־"Claude Safe Storage" במחזיק המפתחות. בחר **Always Allow**. אחרי כל החלה מחדש (למשל אחרי עדכון) השאלה עלולה לחזור פעם אחת.

## התכונות (בחלון: הריבועים ו"אפשרויות נוספות"; בתפריט הטקסט: אותם מקשים כמו במקורי)

| מקש | תכונה | ברירת מחדל |
| :---: | :--- | :---: |
| **A** | כיוון טקסט עברית/ערבית — מתקן פסקאות, רשימות וטבלאות שמתחילות במילה באנגלית | פועל |
| **B** | גופן טקסט מותאם (גופן מותקן, למשל Heebo) — לכל הטקסט / עברית בלבד / ערבית בלבד; תמיד או דרך ההגדרות של Claude | כבוי |
| **C** | שמירת פריסת החלון משמאל לימין כשה־Mac בעברית | כבוי |
| **D** | מניעת חסימות בדפדפן המובנה (טביעת אצבע של Chrome **למק**) | כבוי |
| **E** | ממשק Claude בעברית (התרגום הרשמי של Anthropic) | כבוי |
| **F** | Claude Code עונה בעברית (hooks + output style + CLAUDE.md ב־`~/.claude`) | כבוי |
| **M** | מיקום: עותק נפרד (מומלץ) או במקום — על `/Applications/Claude.app` עצמו, עם גיבוי | עותק |

| # | פעולה |
| :---: | :--- |
| **1** | החל את הפאץ' (סוגר ופותח מחדש את Claude) |
| **2** | הסר את הפאץ' והחזר את המקורי |
| **3** | קיצור דרך בשולחן העבודה "Update Claude RTL" שמחיל מחדש |
| **4** | החלה מחדש אוטומטית אחרי עדכוני Claude (LaunchAgent) |
| **5** | מצב |
| **L** | עברית / English |

### מפרמטרים (כמו `patch.ps1`)

</div>

```bash
# רק כיוון טקסט (ברירת המחדל)
curl -fsSL https://raw.githubusercontent.com/Y-PLONI/claude-desktop-rtl-patch/mac-support/mac/install.sh | bash -s -- --apply
# הכל
curl -fsSL https://raw.githubusercontent.com/Y-PLONI/claude-desktop-rtl-patch/mac-support/mac/install.sh | bash -s -- \
  --custom-font Heebo --custom-font-scope hebrew --force-english-locale on \
  --fix-browser-fingerprint on --hebrew-ui auto --claude-code-hebrew on --apply
# הסרה
curl -fsSL https://raw.githubusercontent.com/Y-PLONI/claude-desktop-rtl-patch/mac-support/mac/install.sh | bash -s -- --remove
```

<div dir="rtl">

כל השמות והערכים של `patch.ps1` עובדים (גם בכתיב `-CustomFont`). בנוסף: `--mode copy|in-place`, `--auto-update on|off`, `--shortcut`, `--no-launch`, `--status`, `--lang he|en`. הבחירות נשמרות ב־`~/Library/Application Support/ClaudeRtlPatch/config.json` ומשמשות גם בהחלה האוטומטית.

## עדכונים

העדכון של Claude עצמו ממשיך לעבוד: החתימה המחודשת שומרת את ה־designated requirement המקורי, כך שהמעדכן של Claude מקבל את הגרסה החדשה (החתומה ע"י Anthropic) ומתקין אותה — בלי הפאץ'. עם אפשרות **4** פועל LaunchAgent שמזהה את זה (ושינוי ב־`/Applications/Claude.app`) ומחיל את הפאץ' מחדש עם ההגדרות השמורות, ומציג התראה. אם הגרסה הישנה פתוחה בזמן שמותקנת גרסה חדשה במקום אחר, ההחלה ממתינה עד ש־Claude ייסגר.

מיד אחרי עדכון Claude רץ כמה שניות בלי הפאץ', ובזמן הזה הוא עלול להחזיר את הממשק לשפת החשבון (אנגלית). החל מ־`mac-1.0.2` הפאץ' זוכר באיזו שפה השתמשת כשהוא פעל, ומחזיר את העברית בהפעלה הבאה. שפה אחרת שבחרת בעצמך נשמרת.

## איך זה עובד

| | Windows (המקורי) | macOS (כאן) |
| :--- | :--- | :--- |
| גיבוי | `.bak` לכל קובץ | שיבוט APFS של החבילה (מיידי, בלי מקום נוסף) |
| הזרקה | `src/asar-patch.cjs` | **אותו עוזר**, על השיבוט |
| בדיקת שלמות | hash חדש בתוך `claude.exe` | hash חדש ב־`ElectronAsarIntegrity` ב־`Info.plist`, **וגם** ה־digest של המילון הזה שמוטמע ב־`Electron Framework` (חדש ב־Electron 45; בלעדיו Claude לא עולה — וזו הסיבה שה־fork הישן הפסיק לעבוד). ה־fuse נשאר דלוק |
| חתימה | החלפת תעודה ב־`cowork-svc.exe` | חתימת ad-hoc ל־Electron Framework, ל־helpers ולחבילה החיצונית; ה־entitlements נשמרים (כולל virtualization ל־Cowork), חוץ מאלה שקשורים ל־Team ID של Anthropic |
| אימות קוד | חתימת RSA על `patch.ps1` | אותה חתימה נבדקת לפני השימוש ב־payloads |

הקבצים: [`install.sh`](install.sh) (הורדה והפעלה), [`patch-mac.mjs`](patch-mac.mjs) (פרמטרים ותפריט טקסט), [`gui/`](gui) ו־[`lib/gui-server.mjs`](lib/gui-server.mjs) (החלון: דף HTML עם הטקסטים של המקורי מ־`src/patcher-gui-strings.json`, שרת על 127.0.0.1 עם טוקן אקראי, ו־WKWebView בחלון נייטיבי), [`lib/`](lib) (הצינור), [`test/`](test) (`node --test mac/test/`).

## הסרה

אפשרות **2** (או `--remove`): מוחקת את העותק (או מחזירה את הגיבוי במצב "במקום"), מבטלת את C ו־F ואת ההחלה האוטומטית.

## אזהרה

זה משנה את Claude Desktop ומחליף את חתימת Anthropic בחתימה מקומית, ועלול לא להתאים לתנאי השימוש של Anthropic. השימוש באחריותך. מצב העותק הנפרד לא נוגע ב־Claude המקורי בכלל.

## קרדיט

[shraga100](https://github.com/shraga100/claude-desktop-rtl-patch) — כל התכונות וה־payloads. [soguy](https://github.com/soguy/claude-desktop-rtl-mac) — צינור המק הראשון (עותק נפרד, entitlements) והאייקון (MIT).

</div>

---

## English

All features of the upstream Windows patch on macOS, using upstream's own payloads read from its signed `patch.ps1` (signature verified first). Install:

```bash
curl -fsSL https://raw.githubusercontent.com/Y-PLONI/claude-desktop-rtl-patch/mac-support/mac/install.sh | bash
```

By default a separate `~/Applications/Claude-RTL.app` is built (APFS clone → same `app.asar` editor as upstream → new header hash written to `Info.plist`'s `ElectronAsarIntegrity`, plus the digest of that dictionary that Electron 45+ pins in `Electron Framework` (`__DATA_CONST,__asar_integrity`) → signature of Electron Framework, its helpers and the outer bundle with a local self-signed identity (created once, kept in its own keychain under `~/Library/Application Support/ClaudeRtlPatch/signing/`, never added to your keychains or the system trust settings), keeping entitlements minus Anthropic-team-bound ones; the outer designated requirement is Anthropic's *or* the local identity's, so Claude's updater still works and macOS can remember the Documents/microphone permissions you grant, across re-patches too). `--mode in-place` patches `/Applications/Claude.app` itself with a clone kept as backup. It opens the same patcher window as upstream (upstream's own English/Hebrew strings, in a native WKWebView window); `--console` gives the text menu. Options A–F, actions 1–4 and all `patch.ps1` switch names are supported; option D reports a macOS Chrome identity. Requirements: Node.js 18+, no Xcode, no sudo. Tests: `node --test mac/test/`.

### The interface turned English after an update

Right after an update Claude runs for a few seconds without the patch, and in that time claude.ai may store the account's language (the server does not accept Hebrew there) over the Hebrew choice. Upstream's `auto` switches to Hebrew only once, so the interface stayed in English although the patch had been re-applied. From `mac-1.0.2` the patched app remembers the language it was last used in and puts Hebrew back (`mac/lib/hebrew-keep.mjs`); another language you pick yourself is kept.

### Permission prompts that keep coming back

Versions up to `mac-1.0.0` signed the patched app ad-hoc *and* kept Anthropic's designated requirement, which an ad-hoc signature can never satisfy (`codesign --verify --verbose=2` printed "does not satisfy its designated Requirement"). macOS could then not match the app to the permissions you had granted, and asked for Documents, microphone and similar access again and again. From `mac-1.0.1` the app is signed with the local identity above, the patcher refuses to install a bundle that does not satisfy its own requirement, and an existing install is re-signed once by the watcher (after Claude is closed). You will be asked once more after that; the answer is then kept.
