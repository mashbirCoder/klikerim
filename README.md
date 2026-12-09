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
| `/#demo` | שלושת המסכים בעמוד אחד עם משתתפים לדוגמה |

## פרוטוקול ה־WebSocket (`/ws`)

לקוח → שרת: `hello {code, pid?, hostToken?}`, `join {code, pid, name}`, `answer {code, pid, qIndex, option}`, `host {code, hostToken, cmd, arg}` (cmd: `open | lock | reveal | board | backReveal | next | end | bots | botsAuto`).

שרת → לקוח: `state {state}` (ללא התשובה הנכונה עד החשיפה), `ack {pid, qIndex, option, accepted}`, `hostRoom {room, state}` למנחה, `noRoom`, `error`.

כל משתתף יכול לשלוח תשובה אחת לשאלה; שליחה חוזרת מחזירה `ack` עם התשובה שכבר נקלטה.
