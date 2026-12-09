# קליקרים

אפליקציה להפעלת חידונים חיים בעברית (RTL): המנחה מכין שאלות, הקהל מצטרף מהטלפון עם קוד או QR, והמקרן מציג שאלות, טיימר, תרשים הצבעות, דירוג ופודיום. נארז כ־PWA.

## מבנה

- `public/` — הצד הקדמי (HTML/CSS/JS ללא שלב בנייה). אותם מסכים משמשים גם לדמו הסטטי (ללא שרת: `localStorage` + `BroadcastChannel`) וגם לאפליקציה החיה.
- `server/index.js` — Express + WebSocket. מנהל את חדרי המשחק (`Room`): השרת קובע את זמן הסגירה, מאמת את המנחה לפי `hostToken`, ושומר את התשובה הנכונה ואת התפלגות הקולות עד לחשיפה.
- `server/db.js` — PostgreSQL (טבלאות `quizzes` ו־`rooms` עם JSONB). ללא `DATABASE_URL` השרת רץ בזיכרון בלבד.

## הרצה מקומית

```bash
npm install
DATABASE_URL=postgres://... npm start   # או בלי DATABASE_URL לזיכרון בלבד
```

ואז `http://localhost:10000`.

## פריסה ב־Render

`render.yaml` מגדיר שירות Web (Node) ומסד PostgreSQL. אפשר גם ליצור ידנית: Web Service מהריפו עם `npm install` / `npm start`, ומשתנה סביבה `DATABASE_URL`.

## מסכים

| כתובת | מי |
|---|---|
| `/` | המנחה: החידונים שלי, עורך, מסך מנחה |
| `/j/CODE` | משתתף (הקישור שב־QR) |
| `/s/CODE` | מסך ההקרנה במחשב המקרן |
| `/#demo` | שלושת המסכים בעמוד אחד עם משתתפים לדוגמה. ההדגמה פותחת חדר נפרד (`demo:true`) ואינה נוגעת במשחק חי |
| `/h/CODE/TOKEN` | קישור חד־פעמי להעברת הניהול לטלפון (נוצר מכפתור ״העבר ניהול לטלפון״ במסך המנחה) |

## API

| קריאה | מה |
|---|---|
| `GET /api/health` | `{ok, db}` — האם מחובר ל־PostgreSQL |
| `GET/PUT/DELETE /api/quizzes[/:id]` | חידונים של הבעלים (כותרת `X-Owner`). כל חידון נושא `rev`; `PUT` שולח `expectedRev` ומקבל `409 {error, quiz}` אם בשרת יש גרסה חדשה יותר, `403` אם החידון שייך לבעלים אחר |
| `POST /api/rooms {quizId, demo?}` | פותח חדר ומחזיר `{code, hostToken}` |
| `GET /api/rooms/:code` | מצב ציבורי של החדר (בלי התשובה הנכונה לפני החשיפה) |
| `POST /api/rooms/:code/handoff` (כותרת `X-Host-Token`) | מחזיר `{path, expiresAt}` — קישור `/h/CODE/TOKEN` חד־פעמי, תקף 10 דקות; מבטל קישור קודם |
| `POST /api/rooms/:code/claim {token}` | הטלפון מקבל `hostToken` חדש; המנחה הקודם מקבל `hostRevoked` ומסך ההקרנה ממשיך כרגיל |
| `POST /api/_test/fail-saves {on}` | רק עם `KLIKERIM_TEST_HOOKS=1` (staging): מכשיל שמירות תשובות כדי לבדוק את מסלול ״נסה שוב״ |

## פרוטוקול ה־WebSocket (`/ws`)

לקוח → שרת: `hello {code, pid?, hostToken?}`, `join {code, pid, name}`, `answer {code, pid, qIndex, option}`, `host {code, hostToken, cmd, arg}` (cmd: `open | lock | reveal | board | backReveal | next | end | bots | botsAuto`; `bots`/`botsAuto` פועלים רק בחדרי דמו).

שרת → לקוח: `state {state}` (ללא התשובה הנכונה עד החשיפה), `ack {pid, qIndex, option, accepted, reason?}`, `hostRoom {room, state}` למנחה, `hostRevoked` למנחה שהניהול נלקח ממנו, `noRoom`, `error`.

### קליטת תשובות

- השרת שומר את התשובה במסד **לפני** שהוא מחזיר `ack {accepted:true}`; הטלפון מציג ״שולח…״ עד אז ו״התשובה נקלטה ✓״ אחרי.
- תשובה אחת לכל משתתף לכל שאלה. לחיצה כפולה, שליחה חוזרת או התחברות מחדש מחזירות את אותו `ack` ולא מוסיפות קול.
- `accepted:false` מגיע עם `reason`: `locked` (הזמן נגמר / המענה ננעל), `invalid`, או `save` (השמירה נכשלה — הטלפון מציע ״נסה שוב״ והקול לא נספר).
- השרת לבדו קובע את סיום הזמן (`closesAt`); הטלפונים מציגים טיימר לפי `serverNow`.

## בדיקות קבלה

`tests/acceptance.py` מריץ עם Playwright (Python, ערוץ Edge) את כל התרחישים מול שרת רץ, בחלונות דפדפן נפרדים למנחה, למקרן, לשלושה משתתפים ולטלפון של המנחה:

```bash
pip install playwright
python tests/acceptance.py https://klikerim-staging.onrender.com ./screenshots
```

התרחישים: עורך (שמירה מאושרת, ״שמור והוסף״, מחיקה ו״בטל״, מה חסר להפעלה), חדר ו־QR, העברת ניהול לטלפון, ספירת קולות (לחיצה כפולה, רענון, ניתוק ושחזור, כשל שמירה, נעילת זמן), חשיפה, דירוג עם תיקו, פודיום, הדגמה בחדר נפרד, ופריסה ב־320px וב־1920px. בדיקת ״כשל שמירה״ דורשת שרת עם `KLIKERIM_TEST_HOOKS=1`.
