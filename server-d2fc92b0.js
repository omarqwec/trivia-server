/*
 * سيرفر «تحدي المعلومات» - ملف واحد مستقل (Node.js فقط، بدون مكتبات).
 * يعمل على Render أو أي استضافة Node:  node server.js
 * المنفذ من متغير البيئة PORT (تضبطه الاستضافة تلقائياً).
 * رمز المطوّر الاختياري من متغير البيئة DEV_CODE.
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const url = require('url');
const crypto = require('crypto');

const PORT = process.env.PORT || 3000;
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const QUESTIONS_FILE = path.join(DATA_DIR, 'questions.json');
const SCORES_FILE = path.join(DATA_DIR, 'scores.json');
const STATE_FILE = path.join(DATA_DIR, 'state.json');

const QUESTIONS_PER_ROUND = 10;
const MAX_ROUND_SCORE = 500;      // حماية بسيطة من القيم المبالغ فيها
const MAX_LEVEL = 50;
const MAX_NAME = 18;
const DEV_CODE = (process.env.DEV_CODE || '').trim();

// ---------- غرف اللعب الجماعي (مضمّنة) ----------
const rooms = (function () {
  /*
   * غرف اللعب الجماعي (لاعبان في نفس الغرفة بنفس الأسئلة في نفس الوقت).
   * كل شيء في الذاكرة: الغرف تُحذف بعد انتهائها أو بعد 30 دقيقة من الخمول.
   * لا مكتبات خارجية.
   *
   * المساعدات (Power-ups) لكل لاعب، استخدام واحد من كل نوع في المباراة:
   *   extra_time  +5 ثوانٍ لوقت إجابتي أنا
   *   fifty       حذف إجابتين خاطئتين من شاشتي
   *   freeze      تجميد الخصم 3 ثوانٍ (لا يستطيع الإجابة)
   */

  const QUESTION_TIME_MS = 15000;   // 15 ثانية لكل سؤال
  const EXTRA_TIME_MS = 5000;       // مكافأة الوقت
  const FREEZE_MS = 3000;           // مدة التجميد
  const REVEAL_TIME_MS = 2600;      // مدة إظهار الإجابة الصحيحة قبل السؤال التالي
  const ROOM_QUESTIONS = 10;
  const ROOM_TTL_MS = 30 * 60 * 1000;
  const CODE_LETTERS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const POWERUPS = ['extra_time', 'fifty', 'freeze'];

  const rooms = new Map(); // code -> room

  function makeCode() {
    let code;
    do {
      code = '';
      for (let i = 0; i < 6; i++) {
        code += CODE_LETTERS[Math.floor(Math.random() * CODE_LETTERS.length)];
      }
    } while (rooms.has(code));
    return code;
  }

  function shuffle(list) {
    const a = list.slice();
    for (let i = a.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [a[i], a[j]] = [a[j], a[i]];
    }
    return a;
  }

  function cleanName(name) {
    const s = String(name == null ? '' : name).trim().replace(/\s+/g, ' ');
    return s.slice(0, 18) || 'لاعب';
  }

  function pickQuestions(bank, count) {
    return shuffle(bank).slice(0, Math.min(count, bank.length));
  }

  function newPlayer(id, name) {
    return {
      id,
      name: cleanName(name),
      score: 0,
      correct: 0,
      answered: false,
      answeredAt: 0,
      choice: null,
      deadline: 0,
      frozenUntil: 0,
      hidden: [],
      used: {}
    };
  }

  function createRoom(bank, playerId, name) {
    cleanup();
    const code = makeCode();
    const room = {
      code,
      createdAt: Date.now(),
      touchedAt: Date.now(),
      status: 'waiting',
      players: [newPlayer(playerId, name)],
      questions: pickQuestions(bank, ROOM_QUESTIONS),
      index: 0,
      questionStartedAt: 0,
      questionEndsAt: 0,
      revealUntil: 0,
      reveal: null
    };
    rooms.set(code, room);
    return room;
  }

  function joinRoom(code, playerId, name) {
    const room = rooms.get(String(code || '').toUpperCase());
    if (!room) return { error: 'room_not_found' };
    if (room.players.some((p) => p.id === playerId)) return { room };
    if (room.status !== 'waiting' || room.players.length >= 2) return { error: 'room_full' };
    room.players.push(newPlayer(playerId, name));
    room.touchedAt = Date.now();
    startRoom(room);
    return { room };
  }

  function startRoom(room) {
    room.status = 'playing';
    room.index = 0;
    beginQuestion(room);
  }

  function beginQuestion(room) {
    const now = Date.now();
    room.players.forEach((p) => {
      p.answered = false;
      p.answeredAt = 0;
      p.choice = null;
      p.frozenUntil = 0;
      p.hidden = [];
      p.deadline = now + QUESTION_TIME_MS;
    });
    room.reveal = null;
    room.revealUntil = 0;
    room.questionStartedAt = now;
    room.questionEndsAt = maxDeadline(room);
  }

  function maxDeadline(room) {
    return room.players.reduce((max, p) => Math.max(max, p.deadline), 0);
  }

  function currentQuestion(room) {
    return room.questions[room.index] || null;
  }

  function allAnswered(room) {
    return room.players.length >= 2 && room.players.every((p) => p.answered);
  }

  function closeQuestion(room, reason) {
    const q = currentQuestion(room);
    if (!q || room.reveal) return;
    let first = null;
    const gained = {};
    room.players.forEach((p) => {
      const ok = p.choice === q.answer;
      let points = 0;
      if (ok) {
        p.correct += 1;
        if (!first) {
          first = p.id;
          const remaining = Math.max(0, p.deadline - (p.answeredAt || Date.now()));
          points = 10 + Math.min(10, Math.round(remaining / 1000));
        } else {
          points = 10;
        }
        p.score += points;
      }
      gained[p.id] = points;
    });
    room.reveal = {
      reason,
      correctIndex: q.answer,
      firstCorrect: first,
      gained,
      at: Date.now()
    };
    room.revealUntil = Date.now() + REVEAL_TIME_MS;
  }

  function advance(room) {
    if (room.index + 1 >= room.questions.length) {
      room.status = 'finished';
      room.reveal = null;
      room.revealUntil = 0;
      return;
    }
    room.index += 1;
    beginQuestion(room);
  }

  function tick(room) {
    if (room.status !== 'playing') return;
    const now = Date.now();
    if (!room.reveal) {
      // من انتهى وقته ولم يجب يُحسب مجيباً بلا نقاط
      room.players.forEach((p) => {
        if (!p.answered && p.deadline > 0 && now >= p.deadline) {
          p.answered = true;
          p.answeredAt = now;
          p.choice = null;
        }
      });
      if (allAnswered(room)) closeQuestion(room, 'answered');
      else if (now >= maxDeadline(room)) closeQuestion(room, 'timeout');
    } else if (now >= room.revealUntil) {
      advance(room);
    }
  }

  function answer(room, playerId, questionIndex, choice) {
    if (room.status !== 'playing') return { error: 'not_playing' };
    if (!room.reveal) {
      const p = room.players.find((x) => x.id === playerId);
      if (!p) return { error: 'not_in_room' };
      if (Number(questionIndex) !== room.index) return { error: 'wrong_question' };
      if (p.answered) return { error: 'already_answered' };
      if (Date.now() < p.frozenUntil) return { error: 'frozen' };
      if (Date.now() >= p.deadline) return { error: 'too_late' };
      p.choice = Number(choice);
      p.answered = true;
      p.answeredAt = Date.now();
      room.touchedAt = Date.now();
      if (allAnswered(room)) closeQuestion(room, 'answered');
    }
    return {};
  }

  /** استخدام مساعدة. تُنفّذ على السيرفر حتى لا يمكن الغش من التطبيق. */
  function powerup(room, playerId, kind) {
    const type = String(kind || '');
    if (POWERUPS.indexOf(type) === -1) return { error: 'bad_powerup' };
    if (room.status !== 'playing') return { error: 'not_playing' };
    if (room.reveal) return { error: 'not_playing' };
    const p = room.players.find((x) => x.id === playerId);
    if (!p) return { error: 'not_in_room' };
    if (p.used[type]) return { error: 'already_used' };
    if (p.answered) return { error: 'already_answered' };
    const q = currentQuestion(room);
    if (!q) return { error: 'not_playing' };
    const opponent = room.players.find((x) => x.id !== playerId);

    if (type === 'extra_time') {
      p.deadline += EXTRA_TIME_MS;
      room.questionEndsAt = maxDeadline(room);
    } else if (type === 'fifty') {
      const wrong = [];
      for (let i = 0; i < q.choices.length; i++) {
        if (i !== q.answer) wrong.push(i);
      }
      p.hidden = shuffle(wrong).slice(0, 2);
    } else if (type === 'freeze') {
      if (!opponent) return { error: 'no_opponent' };
      opponent.frozenUntil = Date.now() + FREEZE_MS;
    }

    p.used[type] = true;
    room.touchedAt = Date.now();
    return { ok: true, kind: type };
  }

  function winnerOf(room) {
    if (room.players.length < 2) return null;
    const [a, b] = room.players;
    if (a.score === b.score) return 'tie';
    return a.score > b.score ? a.id : b.id;
  }

  /** الحالة التي تُرسل للعميل (بدون الإجابة الصحيحة إلا وقت الكشف). */
  function publicState(room, viewerId) {
    tick(room);
    const q = currentQuestion(room);
    const me = room.players.find((p) => p.id === viewerId) || null;
    const opponent = room.players.find((p) => p.id !== viewerId) || null;
    const now = Date.now();
    const payload = {
      code: room.code,
      status: room.status,
      index: room.index,
      total: room.questions.length,
      serverTime: now,
      questionEndsAt: room.questionEndsAt,
      revealUntil: room.revealUntil,
      playersCount: room.players.length,
      powerups: POWERUPS,
      me: me ? {
        id: me.id,
        name: me.name,
        score: me.score,
        correct: me.correct,
        answered: me.answered,
        choice: me.choice,
        deadline: me.deadline,
        frozenUntil: me.frozenUntil,
        hidden: me.hidden,
        used: me.used
      } : null,
      opponent: opponent ? {
        id: opponent.id,
        name: opponent.name,
        score: opponent.score,
        correct: opponent.correct,
        answered: opponent.answered,
        frozen: opponent.frozenUntil > now
      } : null,
      winner: room.status === 'finished' ? winnerOf(room) : null
    };
    if (q && room.status === 'playing') {
      payload.question = {
        id: q.id,
        text: q.question,
        choices: q.choices,
        category: q.category || ''
      };
    }
    if (room.reveal) {
      payload.reveal = {
        correctIndex: room.reveal.correctIndex,
        firstCorrect: room.reveal.firstCorrect,
        gained: room.reveal.gained,
        reason: room.reveal.reason
      };
    }
    return payload;
  }

  /** لاعب يغادر: إن كانت المباراة جارية يعتبر خصمه فائزاً. */
  function leave(room, playerId) {
    const before = room.players.length;
    room.players = room.players.filter((p) => p.id !== playerId);
    room.touchedAt = Date.now();
    if (room.players.length === 0) {
      rooms.delete(room.code);
      return;
    }
    if (before >= 2 && room.status === 'playing') {
      room.status = 'finished';
      room.reveal = null;
      room.revealUntil = 0;
    }
  }

  function cleanup() {
    const now = Date.now();
    for (const [code, room] of rooms) {
      if (now - room.touchedAt > ROOM_TTL_MS) rooms.delete(code);
    }
  }

  function getRoom(code) {
    return rooms.get(String(code || '').toUpperCase()) || null;
  }

  return {
    QUESTION_TIME_MS,
    ROOM_QUESTIONS,
    POWERUPS,
    createRoom,
    joinRoom,
    answer,
    powerup,
    leave,
    publicState,
    getRoom,
    cleanup,
    count: () => rooms.size
  };
})();

// ---------- تحميل بنك الأسئلة ----------

let BANK = [];
function loadBank() {
  const raw = fs.readFileSync(QUESTIONS_FILE, 'utf8');
  const parsed = JSON.parse(raw);
  BANK = (parsed.questions || []).filter(
    (q) => q && Array.isArray(q.choices) && q.choices.length === 4 &&
      Number.isInteger(q.answer) && q.answer >= 0 && q.answer < 4
  );
  console.log('loaded ' + BANK.length + ' questions');
}
// الأسئلة مضمّنة داخل الملف (لا حاجة لملف questions.json)
const QUESTIONS_INLINE = {"version":1,"language":"ar","questions":[{"id":1,"question":"ما هي عاصمة مصر؟","choices":["القاهرة","الإسكندرية","الجيزة","أسوان"],"answer":0,"category":"جغرافيا","difficulty":"easy"},{"id":2,"question":"ما هي عاصمة المملكة العربية السعودية؟","choices":["الرياض","جدة","مكة المكرمة","الدمام"],"answer":0,"category":"جغرافيا","difficulty":"easy"},{"id":3,"question":"ما هي عاصمة المغرب؟","choices":["الرباط","الدار البيضاء","مراكش","فاس"],"answer":0,"category":"جغرافيا","difficulty":"easy"},{"id":4,"question":"ما هي عاصمة الإمارات العربية المتحدة؟","choices":["أبو ظبي","دبي","الشارقة","العين"],"answer":0,"category":"جغرافيا","difficulty":"easy"},{"id":5,"question":"ما هي عاصمة الأردن؟","choices":["عمّان","إربد","الزرقاء","العقبة"],"answer":0,"category":"جغرافيا","difficulty":"easy"},{"id":6,"question":"ما هو أطول نهر في العالم؟","choices":["النيل","الأمازون","المسيسيبي","اليانغتسي"],"answer":0,"category":"جغرافيا","difficulty":"easy"},{"id":7,"question":"ما هو أكبر محيط في العالم؟","choices":["المحيط الهادئ","المحيط الأطلسي","المحيط الهندي","المحيط المتجمد الشمالي"],"answer":0,"category":"جغرافيا","difficulty":"easy"},{"id":8,"question":"ما هي أكبر قارة في العالم من حيث المساحة؟","choices":["آسيا","أفريقيا","أوروبا","أمريكا الشمالية"],"answer":0,"category":"جغرافيا","difficulty":"easy"},{"id":9,"question":"ما هي أصغر قارة في العالم؟","choices":["أستراليا","أوروبا","أنتاركتيكا","أمريكا الجنوبية"],"answer":0,"category":"جغرافيا","difficulty":"easy"},{"id":10,"question":"في أي قارة تقع مصر؟","choices":["أفريقيا","آسيا","أوروبا","أستراليا"],"answer":0,"category":"جغرافيا","difficulty":"easy"},{"id":11,"question":"ما هي أكبر صحراء حارة في العالم؟","choices":["الصحراء الكبرى","الربع الخالي","صحراء جوبي","صحراء كالاهاري"],"answer":0,"category":"جغرافيا","difficulty":"easy"},{"id":12,"question":"ما هو أعلى جبل في العالم؟","choices":["قمة إيفرست","كيليمنجارو","مونت بلانك","إلبروس"],"answer":0,"category":"جغرافيا","difficulty":"easy"},{"id":13,"question":"ما هي عاصمة فرنسا؟","choices":["باريس","ليون","مرسيليا","نيس"],"answer":0,"category":"جغرافيا","difficulty":"easy"},{"id":14,"question":"ما هي عاصمة اليابان؟","choices":["طوكيو","أوساكا","كيوتو","ناغويا"],"answer":0,"category":"جغرافيا","difficulty":"easy"},{"id":15,"question":"ما هي عاصمة تركيا؟","choices":["أنقرة","إسطنبول","إزمير","بورصة"],"answer":0,"category":"جغرافيا","difficulty":"easy"},{"id":16,"question":"ما هي عاصمة لبنان؟","choices":["بيروت","طرابلس","صيدا","زحلة"],"answer":0,"category":"جغرافيا","difficulty":"easy"},{"id":17,"question":"ما هي عاصمة العراق؟","choices":["بغداد","البصرة","الموصل","أربيل"],"answer":0,"category":"جغرافيا","difficulty":"easy"},{"id":18,"question":"ما هي عاصمة الكويت؟","choices":["مدينة الكويت","الأحمدي","حولي","الجهراء"],"answer":0,"category":"جغرافيا","difficulty":"easy"},{"id":19,"question":"ما هي عاصمة قطر؟","choices":["الدوحة","الوكرة","الخور","الريان"],"answer":0,"category":"جغرافيا","difficulty":"easy"},{"id":20,"question":"ما هي عاصمة تونس؟","choices":["تونس","صفاقس","سوسة","بنزرت"],"answer":0,"category":"جغرافيا","difficulty":"easy"},{"id":21,"question":"ما هي عاصمة الجزائر؟","choices":["الجزائر","وهران","قسنطينة","عنابة"],"answer":0,"category":"جغرافيا","difficulty":"easy"},{"id":22,"question":"ما هي عاصمة السودان؟","choices":["الخرطوم","بورتسودان","أم درمان","كسلا"],"answer":0,"category":"جغرافيا","difficulty":"easy"},{"id":23,"question":"ما هي عاصمة سوريا؟","choices":["دمشق","حلب","حمص","اللاذقية"],"answer":0,"category":"جغرافيا","difficulty":"easy"},{"id":24,"question":"ما هي عاصمة اليمن؟","choices":["صنعاء","عدن","تعز","الحديدة"],"answer":0,"category":"جغرافيا","difficulty":"easy"},{"id":25,"question":"ما هي عاصمة ليبيا؟","choices":["طرابلس","بنغازي","مصراتة","سبها"],"answer":0,"category":"جغرافيا","difficulty":"easy"},{"id":26,"question":"ما هي عاصمة المملكة المتحدة؟","choices":["لندن","مانشستر","ليفربول","إدنبرة"],"answer":0,"category":"جغرافيا","difficulty":"easy"},{"id":27,"question":"ما هي عاصمة إيطاليا؟","choices":["روما","ميلانو","نابولي","تورينو"],"answer":0,"category":"جغرافيا","difficulty":"easy"},{"id":28,"question":"ما هي عاصمة ألمانيا؟","choices":["برلين","ميونخ","هامبورغ","كولونيا"],"answer":0,"category":"جغرافيا","difficulty":"easy"},{"id":29,"question":"ما هي عاصمة إسبانيا؟","choices":["مدريد","برشلونة","إشبيلية","فالنسيا"],"answer":0,"category":"جغرافيا","difficulty":"easy"},{"id":30,"question":"ما هي عاصمة روسيا؟","choices":["موسكو","سانت بطرسبرغ","قازان","نوفوسيبيرسك"],"answer":0,"category":"جغرافيا","difficulty":"easy"},{"id":31,"question":"ما هو أكبر كوكب في المجموعة الشمسية؟","choices":["المشتري","زحل","الأرض","نبتون"],"answer":0,"category":"علوم","difficulty":"easy"},{"id":32,"question":"أي كوكب يُعرف بالكوكب الأحمر؟","choices":["المريخ","عطارد","الزهرة","أورانوس"],"answer":0,"category":"علوم","difficulty":"easy"},{"id":33,"question":"كم عدد كواكب المجموعة الشمسية؟","choices":["8","7","9","10"],"answer":0,"category":"علوم","difficulty":"easy"},{"id":34,"question":"ما هو الغاز الذي نتنفسه من الهواء؟","choices":["الأكسجين","النيتروجين","ثاني أكسيد الكربون","الهيدروجين"],"answer":0,"category":"علوم","difficulty":"easy"},{"id":35,"question":"ما هو الرمز الكيميائي للماء؟","choices":["H2O","CO2","O2","NaCl"],"answer":0,"category":"علوم","difficulty":"easy"},{"id":36,"question":"ما هو أسرع حيوان بري في العالم؟","choices":["الفهد","الأسد","الحصان","الغزال"],"answer":0,"category":"عالم الحيوان","difficulty":"easy"},{"id":37,"question":"ما هو أكبر حيوان على وجه الأرض؟","choices":["الحوت الأزرق","الفيل الأفريقي","الزرافة","القرش الأبيض"],"answer":0,"category":"عالم الحيوان","difficulty":"easy"},{"id":38,"question":"ما هو العضو المسؤول عن ضخ الدم في الجسم؟","choices":["القلب","الرئة","الكبد","الكلية"],"answer":0,"category":"علوم","difficulty":"easy"},{"id":39,"question":"كم عدد أسنان الإنسان البالغ؟","choices":["32","28","30","36"],"answer":0,"category":"علوم","difficulty":"easy"},{"id":40,"question":"ما هو أقرب كوكب إلى الشمس؟","choices":["عطارد","الزهرة","الأرض","المريخ"],"answer":0,"category":"علوم","difficulty":"easy"},{"id":41,"question":"أي كوكب يشتهر بحلقاته الواضحة؟","choices":["زحل","المشتري","المريخ","عطارد"],"answer":0,"category":"علوم","difficulty":"easy"},{"id":42,"question":"كم عدد عظام جسم الإنسان البالغ؟","choices":["206","180","250","300"],"answer":0,"category":"علوم","difficulty":"easy"},{"id":43,"question":"ما هو المعدن السائل في درجة حرارة الغرفة؟","choices":["الزئبق","الحديد","النحاس","الذهب"],"answer":0,"category":"علوم","difficulty":"easy"},{"id":44,"question":"أي حيوان يُلقّب بسفينة الصحراء؟","choices":["الجمل","الحصان","الحمار","الفيل"],"answer":0,"category":"عالم الحيوان","difficulty":"easy"},{"id":45,"question":"ما هو الغاز الذي تحتاجه النباتات لعملية البناء الضوئي؟","choices":["ثاني أكسيد الكربون","الأكسجين","النيتروجين","الهيدروجين"],"answer":0,"category":"علوم","difficulty":"easy"},{"id":46,"question":"كم يساوي 7 × 8؟","choices":["56","48","64","54"],"answer":0,"category":"رياضيات","difficulty":"easy"},{"id":47,"question":"كم يساوي 12 + 15؟","choices":["27","26","28","25"],"answer":0,"category":"رياضيات","difficulty":"easy"},{"id":48,"question":"ما هو الجذر التربيعي للعدد 81؟","choices":["9","8","7","11"],"answer":0,"category":"رياضيات","difficulty":"easy"},{"id":49,"question":"كم عدد أيام السنة الميلادية العادية؟","choices":["365","360","366","354"],"answer":0,"category":"عام","difficulty":"easy"},{"id":50,"question":"كم عدد أركان الإسلام؟","choices":["5","4","6","3"],"answer":0,"category":"إسلاميات","difficulty":"easy"},{"id":51,"question":"في أي شهر يصوم المسلمون؟","choices":["رمضان","شعبان","رجب","ذو الحجة"],"answer":0,"category":"إسلاميات","difficulty":"easy"},{"id":52,"question":"كم عدد سور القرآن الكريم؟","choices":["114","112","120","100"],"answer":0,"category":"إسلاميات","difficulty":"easy"},{"id":53,"question":"إلى أي جهة يتجه المسلمون في الصلاة؟","choices":["الكعبة المشرفة","المسجد الأقصى","المسجد النبوي","جبل عرفات"],"answer":0,"category":"إسلاميات","difficulty":"easy"},{"id":54,"question":"ما هو أول شهر في السنة الهجرية؟","choices":["محرم","رمضان","صفر","ذو الحجة"],"answer":0,"category":"إسلاميات","difficulty":"easy"},{"id":55,"question":"في أي عام هبط الإنسان على سطح القمر لأول مرة؟","choices":["1969","1959","1975","1981"],"answer":0,"category":"تاريخ","difficulty":"easy"},{"id":56,"question":"من هو أول رئيس لجمهورية مصر العربية؟","choices":["محمد نجيب","جمال عبد الناصر","أنور السادات","حسني مبارك"],"answer":0,"category":"تاريخ","difficulty":"easy"},{"id":57,"question":"من هو العالم الذي وضع قانون الجاذبية؟","choices":["إسحاق نيوتن","ألبرت أينشتاين","جاليليو","أرخميدس"],"answer":0,"category":"تاريخ","difficulty":"easy"},{"id":58,"question":"من هو مخترع المصباح الكهربائي؟","choices":["توماس إديسون","نيكولا تسلا","ألكسندر بيل","غولييلمو ماركوني"],"answer":0,"category":"تاريخ","difficulty":"easy"},{"id":59,"question":"كم عدد لاعبي فريق كرة القدم داخل الملعب؟","choices":["11","10","12","9"],"answer":0,"category":"رياضة","difficulty":"easy"},{"id":60,"question":"كل كم سنة تقام كأس العالم لكرة القدم؟","choices":["4 سنوات","2","3","5"],"answer":0,"category":"رياضة","difficulty":"easy"},{"id":61,"question":"أي منتخب فاز بكأس العالم لكرة القدم 2022؟","choices":["الأرجنتين","فرنسا","البرازيل","ألمانيا"],"answer":0,"category":"رياضة","difficulty":"easy"},{"id":62,"question":"في أي رياضة تُستخدم الكرة الصفراء الصغيرة والمضرب؟","choices":["التنس","كرة السلة","الغولف","الهوكي"],"answer":0,"category":"رياضة","difficulty":"easy"},{"id":63,"question":"أي دولة فازت بأول كأس عالم لكرة القدم في التاريخ؟","choices":["أوروغواي","البرازيل","إيطاليا","الأرجنتين"],"answer":0,"category":"رياضة","difficulty":"easy"},{"id":64,"question":"كم عدد حروف اللغة العربية؟","choices":["28","26","29","30"],"answer":0,"category":"أدب ولغة","difficulty":"easy"},{"id":65,"question":"من هو الشاعر الملقب بأمير الشعراء؟","choices":["أحمد شوقي","حافظ إبراهيم","المتنبي","نزار قباني"],"answer":0,"category":"أدب ولغة","difficulty":"easy"},{"id":66,"question":"من مؤلف رواية أولاد حارتنا؟","choices":["نجيب محفوظ","طه حسين","توفيق الحكيم","يوسف إدريس"],"answer":0,"category":"أدب ولغة","difficulty":"easy"},{"id":67,"question":"ما هو نظام التشغيل المستخدم في هواتف آيفون؟","choices":["iOS","أندرويد","ويندوز","لينكس"],"answer":0,"category":"تقنية","difficulty":"easy"},{"id":68,"question":"ما هي الشركة المطوّرة لنظام أندرويد؟","choices":["جوجل","آبل","مايكروسوفت","أمازون"],"answer":0,"category":"تقنية","difficulty":"easy"},{"id":69,"question":"ما هو أطول حيوان في العالم؟","choices":["الزرافة","الفيل","الجمل","الحصان"],"answer":0,"category":"عالم الحيوان","difficulty":"easy"},{"id":70,"question":"أي حيوان بحري يُرضع صغاره؟","choices":["الحوت","القرش","السلحفاة","الأخطبوط"],"answer":0,"category":"عالم الحيوان","difficulty":"easy"},{"id":71,"question":"ما هو أكبر كوكب صخري في المجموعة الشمسية؟","choices":["الأرض","عطارد","المريخ","الزهرة"],"answer":0,"category":"علوم","difficulty":"easy"},{"id":72,"question":"كم عدد ألوان قوس قزح؟","choices":["7","5","6","9"],"answer":0,"category":"عام","difficulty":"easy"},{"id":73,"question":"ما هي عاصمة ألمانيا قبل إعادة توحيدها؟","choices":["بون","برلين","هامبورغ","دريسدن"],"answer":0,"category":"تاريخ","difficulty":"easy"},{"id":74,"question":"ما هي أصغر دولة في العالم من حيث المساحة؟","choices":["الفاتيكان","موناكو","مالطا","سان مارينو"],"answer":0,"category":"جغرافيا","difficulty":"medium"},{"id":75,"question":"ما هي أكبر دولة في العالم من حيث المساحة؟","choices":["روسيا","كندا","الصين","الولايات المتحدة"],"answer":0,"category":"جغرافيا","difficulty":"medium"},{"id":76,"question":"في أي دولة يقع معظم نهر الأمازون؟","choices":["البرازيل","بيرو","كولومبيا","فنزويلا"],"answer":0,"category":"جغرافيا","difficulty":"medium"},{"id":77,"question":"ما هو البحر الذي يفصل بين مصر والسعودية؟","choices":["البحر الأحمر","البحر المتوسط","بحر العرب","الخليج العربي"],"answer":0,"category":"جغرافيا","difficulty":"medium"},{"id":78,"question":"ما هي أكبر جزيرة في العالم؟","choices":["غرينلاند","مدغشقر","بورنيو","أستراليا"],"answer":0,"category":"جغرافيا","difficulty":"medium"},{"id":79,"question":"ما اسم المضيق الذي يربط البحر المتوسط بالمحيط الأطلسي؟","choices":["مضيق جبل طارق","مضيق هرمز","مضيق باب المندب","مضيق البوسفور"],"answer":0,"category":"جغرافيا","difficulty":"medium"},{"id":80,"question":"ما هي القناة التي تربط البحر الأحمر بالبحر المتوسط؟","choices":["قناة السويس","قناة بنما","قناة كيل","قناة كورنث"],"answer":0,"category":"جغرافيا","difficulty":"medium"},{"id":81,"question":"ما هي عاصمة كندا؟","choices":["أوتاوا","تورونتو","مونتريال","فانكوفر"],"answer":0,"category":"جغرافيا","difficulty":"medium"},{"id":82,"question":"ما هي عاصمة أستراليا؟","choices":["كانبرا","سيدني","ملبورن","بيرث"],"answer":0,"category":"جغرافيا","difficulty":"medium"},{"id":83,"question":"ما هي عاصمة البرازيل؟","choices":["برازيليا","ريو دي جانيرو","ساو باولو","سلفادور"],"answer":0,"category":"جغرافيا","difficulty":"medium"},{"id":84,"question":"ما هي عاصمة الهند؟","choices":["نيودلهي","مومباي","كولكاتا","بنغالور"],"answer":0,"category":"جغرافيا","difficulty":"medium"},{"id":85,"question":"ما هي عاصمة الصين؟","choices":["بكين","شنغهاي","هونغ كونغ","غوانغجو"],"answer":0,"category":"جغرافيا","difficulty":"medium"},{"id":86,"question":"ما هي عاصمة إيران؟","choices":["طهران","أصفهان","شيراز","تبريز"],"answer":0,"category":"جغرافيا","difficulty":"medium"},{"id":87,"question":"ما هي عاصمة باكستان؟","choices":["إسلام آباد","كراتشي","لاهور","بيشاور"],"answer":0,"category":"جغرافيا","difficulty":"medium"},{"id":88,"question":"ما هي عاصمة ماليزيا؟","choices":["كوالالمبور","جاكرتا","بانكوك","مانيلا"],"answer":0,"category":"جغرافيا","difficulty":"medium"},{"id":89,"question":"ما هي عاصمة نيجيريا؟","choices":["أبوجا","لاغوس","كانو","إبادان"],"answer":0,"category":"جغرافيا","difficulty":"medium"},{"id":90,"question":"ما هي عاصمة كينيا؟","choices":["نيروبي","مومباسا","أديس أبابا","دار السلام"],"answer":0,"category":"جغرافيا","difficulty":"medium"},{"id":91,"question":"ما هي عاصمة المكسيك؟","choices":["مكسيكو سيتي","غوادالاخارا","مونتيري","بويبلا"],"answer":0,"category":"جغرافيا","difficulty":"medium"},{"id":92,"question":"ما هي عاصمة كوبا؟","choices":["هافانا","سانتياغو دي كوبا","كاماغوي","غوانتانامو"],"answer":0,"category":"جغرافيا","difficulty":"medium"},{"id":93,"question":"كم عدد الأسنان اللبنية عند الطفل؟","choices":["20","24","28","32"],"answer":0,"category":"علوم","difficulty":"medium"},{"id":94,"question":"كم تبلغ سرعة الضوء تقريباً في الفراغ؟","choices":["300 ألف كيلومتر في الثانية","30 ألف كيلومتر في الثانية","3 ملايين كيلومتر في الثانية","3000 كيلومتر في الثانية"],"answer":0,"category":"علوم","difficulty":"medium"},{"id":95,"question":"ما هو الغاز الأكثر وفرة في الغلاف الجوي للأرض؟","choices":["النيتروجين","الأكسجين","ثاني أكسيد الكربون","الأرغون"],"answer":0,"category":"علوم","difficulty":"medium"},{"id":96,"question":"ما هي وحدة قياس القوة؟","choices":["النيوتن","الجول","الواط","الباسكال"],"answer":0,"category":"علوم","difficulty":"medium"},{"id":97,"question":"من هو صاحب نظرية النسبية؟","choices":["ألبرت أينشتاين","إسحاق نيوتن","ماكس بلانك","نيلز بور"],"answer":0,"category":"علوم","difficulty":"medium"},{"id":98,"question":"كم عدد الكروموسومات في خلية الإنسان؟","choices":["46","44","48","23"],"answer":0,"category":"علوم","difficulty":"medium"},{"id":99,"question":"أي كوكب هو الأقرب في الحجم إلى الأرض؟","choices":["الزهرة","المريخ","عطارد","نبتون"],"answer":0,"category":"علوم","difficulty":"medium"},{"id":100,"question":"أي عضو في الجسم يفرز الأنسولين؟","choices":["البنكرياس","الكبد","الكلية","الطحال"],"answer":0,"category":"علوم","difficulty":"medium"},{"id":101,"question":"أي فيتامين نحصل عليه من أشعة الشمس؟","choices":["فيتامين د","فيتامين أ","فيتامين ج","فيتامين ب12"],"answer":0,"category":"علوم","difficulty":"medium"},{"id":102,"question":"ما هو المرض الناتج عن نقص الحديد في الدم؟","choices":["الأنيميا","السكري","الربو","الضغط"],"answer":0,"category":"علوم","difficulty":"medium"},{"id":103,"question":"في أي عام انتهت الحرب العالمية الثانية؟","choices":["1945","1939","1918","1950"],"answer":0,"category":"تاريخ","difficulty":"medium"},{"id":104,"question":"في أي عام بدأت الحرب العالمية الأولى؟","choices":["1914","1918","1939","1905"],"answer":0,"category":"تاريخ","difficulty":"medium"},{"id":105,"question":"من هو القائد المسلم الذي حرّر القدس في معركة حطين؟","choices":["صلاح الدين الأيوبي","خالد بن الوليد","نور الدين زنكي","عماد الدين زنكي"],"answer":0,"category":"تاريخ","difficulty":"medium"},{"id":106,"question":"في أي عام فُتحت القسطنطينية؟","choices":["1453","1492","1187","1517"],"answer":0,"category":"تاريخ","difficulty":"medium"},{"id":107,"question":"من هو السلطان العثماني الذي فتح القسطنطينية؟","choices":["محمد الفاتح","سليمان القانوني","بايزيد الأول","سليم الأول"],"answer":0,"category":"تاريخ","difficulty":"medium"},{"id":108,"question":"في أي معركة هُزم نابليون هزيمته النهائية؟","choices":["واترلو","أوسترليتز","بورودينو","ليبزيغ"],"answer":0,"category":"تاريخ","difficulty":"medium"},{"id":109,"question":"من هو أول خليفة للمسلمين بعد وفاة النبي محمد؟","choices":["أبو بكر الصديق","عمر بن الخطاب","عثمان بن عفان","علي بن أبي طالب"],"answer":0,"category":"إسلاميات","difficulty":"medium"},{"id":110,"question":"في أي عام قامت ثورة 23 يوليو في مصر؟","choices":["1952","1919","1967","1973"],"answer":0,"category":"تاريخ","difficulty":"medium"},{"id":111,"question":"من مؤلف كتاب كليلة ودمنة بالعربية؟","choices":["ابن المقفع","الجاحظ","ابن خلدون","الأصمعي"],"answer":0,"category":"أدب ولغة","difficulty":"medium"},{"id":112,"question":"من مؤلف كتاب المقدمة الشهير في علم الاجتماع؟","choices":["ابن خلدون","ابن بطوطة","ابن رشد","الفارابي"],"answer":0,"category":"أدب ولغة","difficulty":"medium"},{"id":113,"question":"من هو الشاعر الملقب بشاعر الرسول؟","choices":["حسان بن ثابت","كعب بن زهير","لبيد بن ربيعة","عنترة بن شداد"],"answer":0,"category":"أدب ولغة","difficulty":"medium"},{"id":114,"question":"من مؤلف رواية الحرافيش؟","choices":["نجيب محفوظ","يوسف السباعي","إحسان عبد القدوس","توفيق الحكيم"],"answer":0,"category":"أدب ولغة","difficulty":"medium"},{"id":115,"question":"كتاب الأيام سيرة ذاتية لمن؟","choices":["طه حسين","عباس محمود العقاد","أحمد أمين","سلامة موسى"],"answer":0,"category":"أدب ولغة","difficulty":"medium"},{"id":116,"question":"كم عدد أشواط مباراة كرة السلة؟","choices":["4","2","3","5"],"answer":0,"category":"رياضة","difficulty":"medium"},{"id":117,"question":"كم عدد لاعبي فريق الكرة الطائرة داخل الملعب؟","choices":["6","5","7","8"],"answer":0,"category":"رياضة","difficulty":"medium"},{"id":118,"question":"من هو أسرع رجل في العالم في سباق 100 متر؟","choices":["يوسين بولت","كارل لويس","أسافا باول","تايسون غاي"],"answer":0,"category":"رياضة","difficulty":"medium"},{"id":119,"question":"في أي دولة يلعب نادي ريال مدريد؟","choices":["إسبانيا","البرتغال","إيطاليا","فرنسا"],"answer":0,"category":"رياضة","difficulty":"medium"},{"id":120,"question":"كم دقيقة يستغرق الشوط الواحد في كرة القدم؟","choices":["45 دقيقة","40","50","30"],"answer":0,"category":"رياضة","difficulty":"medium"},{"id":121,"question":"من هو مؤسس شركة مايكروسوفت؟","choices":["بيل جيتس","ستيف جوبز","مارك زوكربيرغ","إيلون ماسك"],"answer":0,"category":"تقنية","difficulty":"medium"},{"id":122,"question":"من هو مؤسس شركة آبل؟","choices":["ستيف جوبز","بيل جيتس","جيف بيزوس","لاري بيج"],"answer":0,"category":"تقنية","difficulty":"medium"},{"id":123,"question":"ما هي أصغر وحدة لتخزين البيانات؟","choices":["البت","البايت","الكيلوبايت","الميغابايت"],"answer":0,"category":"تقنية","difficulty":"medium"},{"id":124,"question":"كم عدد أجزاء القرآن الكريم؟","choices":["30 جزءاً","20","40","60"],"answer":0,"category":"إسلاميات","difficulty":"medium"},{"id":125,"question":"كم عدد الصلوات المفروضة في اليوم؟","choices":["5","3","6","7"],"answer":0,"category":"إسلاميات","difficulty":"medium"},{"id":126,"question":"ما هو أول مسجد بُني في الإسلام؟","choices":["مسجد قباء","المسجد النبوي","المسجد الحرام","المسجد الأقصى"],"answer":0,"category":"إسلاميات","difficulty":"medium"},{"id":127,"question":"في أي سنة هجرية وقعت غزوة بدر؟","choices":["2 هجرية","1 هجرية","5 هجرية","8 هجرية"],"answer":0,"category":"إسلاميات","difficulty":"medium"},{"id":128,"question":"كم عدد الأشهر الحرم في السنة الهجرية؟","choices":["4","3","5","2"],"answer":0,"category":"إسلاميات","difficulty":"medium"},{"id":129,"question":"ما هي عاصمة أستراليا الاقتصادية وأكبر مدنها؟","choices":["سيدني","كانبرا","ملبورن","بريزبان"],"answer":0,"category":"جغرافيا","difficulty":"medium"},{"id":130,"question":"ما هو الحيوان الذي يستطيع تغيير لون جلده؟","choices":["الحرباء","الضفدع","السلحفاة","التمساح"],"answer":0,"category":"عالم الحيوان","difficulty":"medium"},{"id":131,"question":"كم عدد قلوب الأخطبوط؟","choices":["3","1","2","4"],"answer":0,"category":"عالم الحيوان","difficulty":"medium"},{"id":132,"question":"ما هي أعمق نقطة في محيطات العالم؟","choices":["خندق ماريانا","خندق تونغا","خندق بورتو ريكو","خندق جاوة"],"answer":0,"category":"جغرافيا","difficulty":"hard"},{"id":133,"question":"ما هي أطول سلسلة جبال في العالم فوق سطح البحر؟","choices":["الأنديز","الهيمالايا","روكي","الألب"],"answer":0,"category":"جغرافيا","difficulty":"hard"},{"id":134,"question":"ما هي عاصمة منغوليا؟","choices":["أولان باتور","أستانا","طشقند","باكو"],"answer":0,"category":"جغرافيا","difficulty":"hard"},{"id":135,"question":"ما هي عاصمة النرويج؟","choices":["أوسلو","ستوكهولم","كوبنهاغن","هلسنكي"],"answer":0,"category":"جغرافيا","difficulty":"hard"},{"id":136,"question":"ما هي عاصمة البرتغال؟","choices":["لشبونة","بورتو","مدريد","إشبيلية"],"answer":0,"category":"جغرافيا","difficulty":"hard"},{"id":137,"question":"ما هي عاصمة الأرجنتين؟","choices":["بوينس آيرس","سانتياغو","ليما","مونتيفيديو"],"answer":0,"category":"جغرافيا","difficulty":"hard"},{"id":138,"question":"ما هي عاصمة كازاخستان؟","choices":["أستانا","ألماتي","طشقند","بشكيك"],"answer":0,"category":"جغرافيا","difficulty":"hard"},{"id":139,"question":"ما هي عاصمة أوزبكستان؟","choices":["طشقند","سمرقند","بخارى","عشق آباد"],"answer":0,"category":"جغرافيا","difficulty":"hard"},{"id":140,"question":"ما هي عاصمة أذربيجان؟","choices":["باكو","يريفان","تبليسي","عشق آباد"],"answer":0,"category":"جغرافيا","difficulty":"hard"},{"id":141,"question":"ما هي عاصمة فيتنام؟","choices":["هانوي","هو تشي منه","دا نانغ","هوي"],"answer":0,"category":"جغرافيا","difficulty":"hard"},{"id":142,"question":"ما هي عاصمة إثيوبيا؟","choices":["أديس أبابا","أسمرة","نيروبي","جيبوتي"],"answer":0,"category":"جغرافيا","difficulty":"hard"},{"id":143,"question":"ما هي عاصمة السنغال؟","choices":["داكار","أبوجا","باماكو","أكرا"],"answer":0,"category":"جغرافيا","difficulty":"hard"},{"id":144,"question":"ما هي عاصمة تنزانيا؟","choices":["دودوما","دار السلام","كمبالا","لوساكا"],"answer":0,"category":"جغرافيا","difficulty":"hard"},{"id":145,"question":"ما هي أعلى شلالات في العالم؟","choices":["شلالات آنجل","شلالات نياغرا","شلالات فيكتوريا","شلالات إجوازو"],"answer":0,"category":"جغرافيا","difficulty":"hard"},{"id":146,"question":"ما هو أكبر بحر داخلي في العالم؟","choices":["بحر قزوين","البحر الأسود","البحر الميت","بحر آرال"],"answer":0,"category":"جغرافيا","difficulty":"hard"},{"id":147,"question":"ما هي أخفض نقطة على سطح الأرض؟","choices":["البحر الميت","منخفض الفيوم","وادي الموت","بحيرة تشاد"],"answer":0,"category":"جغرافيا","difficulty":"hard"},{"id":148,"question":"ما هو الرمز الكيميائي لعنصر الحديد؟","choices":["Fe","Fr","Ir","F"],"answer":0,"category":"علوم","difficulty":"hard"},{"id":149,"question":"من هو مكتشف البنسلين؟","choices":["ألكسندر فليمنغ","لويس باستور","روبرت كوخ","إدوارد جينر"],"answer":0,"category":"علوم","difficulty":"hard"},{"id":150,"question":"ما هي وحدة قياس شدة التيار الكهربائي؟","choices":["الأمبير","الفولت","الأوم","الواط"],"answer":0,"category":"علوم","difficulty":"hard"},{"id":151,"question":"كم تبلغ سرعة الصوت في الهواء تقريباً؟","choices":["343 متراً في الثانية","1500 متر في الثانية","100 متر في الثانية","5000 متر في الثانية"],"answer":0,"category":"علوم","difficulty":"hard"},{"id":152,"question":"من هو مكتشف الإلكترون؟","choices":["جوزيف جون طومسون","إرنست رذرفورد","نيلز بور","جيمس تشادويك"],"answer":0,"category":"علوم","difficulty":"hard"},{"id":153,"question":"من هو العالم الذي اكتشف نواة الذرة؟","choices":["إرنست رذرفورد","جون دالتون","مايكل فاراداي","ديمتري مندليف"],"answer":0,"category":"علوم","difficulty":"hard"},{"id":154,"question":"كم عدد أزواج الأعصاب القحفية في جسم الإنسان؟","choices":["12 زوجاً","10 أزواج","14 زوجاً","8 أزواج"],"answer":0,"category":"علوم","difficulty":"hard"},{"id":155,"question":"من هو العالم الذي وضع قوانين الوراثة؟","choices":["غريغور مندل","تشارلز داروين","لويس باستور","كارل لينيوس"],"answer":0,"category":"علوم","difficulty":"hard"},{"id":156,"question":"ما هو العنصر الأكثر وفرة في القشرة الأرضية؟","choices":["الأكسجين","السيليكون","الحديد","الألمنيوم"],"answer":0,"category":"علوم","difficulty":"hard"},{"id":157,"question":"ما هي وحدة قياس الطاقة؟","choices":["الجول","النيوتن","الواط","الأمبير"],"answer":0,"category":"علوم","difficulty":"hard"},{"id":158,"question":"في أي عام سقطت غرناطة آخر معاقل المسلمين في الأندلس؟","choices":["1492","1453","1086","1517"],"answer":0,"category":"تاريخ","difficulty":"hard"},{"id":159,"question":"من هو مؤسس الدولة الأموية؟","choices":["معاوية بن أبي سفيان","عبد الملك بن مروان","الوليد بن عبد الملك","عمر بن عبد العزيز"],"answer":0,"category":"تاريخ","difficulty":"hard"},{"id":160,"question":"من هو الخليفة الذي أسّس مدينة بغداد؟","choices":["أبو جعفر المنصور","هارون الرشيد","المأمون","المعتصم"],"answer":0,"category":"تاريخ","difficulty":"hard"},{"id":161,"question":"في أي عام وقعت معركة عين جالوت؟","choices":["1260","1187","1453","1258"],"answer":0,"category":"تاريخ","difficulty":"hard"},{"id":162,"question":"من هو القائد الذي قاد فتح الأندلس؟","choices":["طارق بن زياد","موسى بن نصير","عقبة بن نافع","عمرو بن العاص"],"answer":0,"category":"تاريخ","difficulty":"hard"},{"id":163,"question":"من هو أول من وضع قواعد علم النحو العربي؟","choices":["أبو الأسود الدؤلي","سيبويه","الخليل بن أحمد","الكسائي"],"answer":0,"category":"أدب ولغة","difficulty":"hard"},{"id":164,"question":"من هو مؤلف كتاب تاريخ الرسل والملوك؟","choices":["الطبري","ابن الأثير","المسعودي","ابن كثير"],"answer":0,"category":"أدب ولغة","difficulty":"hard"},{"id":165,"question":"من مؤلف رسالة الغفران؟","choices":["أبو العلاء المعري","الجاحظ","بديع الزمان الهمذاني","ابن حزم"],"answer":0,"category":"أدب ولغة","difficulty":"hard"},{"id":166,"question":"من مؤلف رواية موسم الهجرة إلى الشمال؟","choices":["الطيب صالح","الطاهر بن جلون","نجيب محفوظ","حنا مينه"],"answer":0,"category":"أدب ولغة","difficulty":"hard"},{"id":167,"question":"من هو مؤسس فن المقامات في الأدب العربي؟","choices":["بديع الزمان الهمذاني","الجاحظ","الحريري","ابن المقفع"],"answer":0,"category":"أدب ولغة","difficulty":"hard"},{"id":168,"question":"من مؤلف رواية البؤساء؟","choices":["فيكتور هوغو","ليو تولستوي","تشارلز ديكنز","إميل زولا"],"answer":0,"category":"أدب ولغة","difficulty":"hard"},{"id":169,"question":"كم عدد المربعات على رقعة الشطرنج؟","choices":["64","81","100","56"],"answer":0,"category":"عام","difficulty":"hard"},{"id":170,"question":"كم عدد قطع الشطرنج لكل لاعب في بداية المباراة؟","choices":["16","12","20","18"],"answer":0,"category":"عام","difficulty":"hard"},{"id":171,"question":"ما هو أطول مبنى في العالم حالياً؟","choices":["برج خليفة","برج شنغهاي","أبراج الكويت","برج إيفل"],"answer":0,"category":"عام","difficulty":"hard"},{"id":172,"question":"ما هي أكبر دولة عربية من حيث المساحة؟","choices":["الجزائر","السعودية","السودان","ليبيا"],"answer":0,"category":"جغرافيا","difficulty":"hard"},{"id":173,"question":"كم عدد الدول الأعضاء في جامعة الدول العربية؟","choices":["22","20","25","18"],"answer":0,"category":"عام","difficulty":"hard"},{"id":174,"question":"ما هي الدولة الأكثر سكاناً في العالم حالياً؟","choices":["الهند","الصين","الولايات المتحدة","إندونيسيا"],"answer":0,"category":"جغرافيا","difficulty":"hard"},{"id":175,"question":"من قاد أول رحلة بحرية طافت حول العالم؟","choices":["فرديناند ماجلان","كريستوفر كولومبوس","فاسكو دا غاما","جيمس كوك"],"answer":0,"category":"تاريخ","difficulty":"hard"},{"id":176,"question":"من هو العالم الذي اكتشف قانون الطفو؟","choices":["أرخميدس","أقليدس","بطليموس","فيثاغورس"],"answer":0,"category":"علوم","difficulty":"hard"}]};
BANK = (QUESTIONS_INLINE.questions || []).filter(
  (q) => q && Array.isArray(q.choices) && q.choices.length === 4 &&
    Number.isInteger(q.answer) && q.answer >= 0 && q.answer < 4
);
console.log('loaded ' + BANK.length + ' questions (inline)');

// ---------- تخزين بسيط للنقاط (ملف JSON) ----------

let scores = {}; // playerId -> { name, total, best, level, updated }
function loadScores() {
  try {
    if (fs.existsSync(SCORES_FILE)) {
      scores = JSON.parse(fs.readFileSync(SCORES_FILE, 'utf8')) || {};
    }
  } catch (e) {
    console.error('could not read scores file', e.message);
    scores = {};
  }
}
let saveTimer = null;
function scheduleSave() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    try {
      fs.mkdirSync(DATA_DIR, { recursive: true });
      fs.writeFileSync(SCORES_FILE, JSON.stringify(scores), 'utf8');
    } catch (e) {
      console.error('could not write scores file', e.message);
    }
  }, 1500);
}
loadScores();

// ---------- حالة التطبيق (صيانة / تحديث إجباري) ----------

let appState = {
  maintenance: { on: false, message: '' },
  update: { on: false, minVersionCode: 0, message: '' }
};
function loadAppState() {
  try {
    if (fs.existsSync(STATE_FILE)) {
      const saved = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')) || {};
      if (saved.maintenance) appState.maintenance = {
        on: Boolean(saved.maintenance.on),
        message: String(saved.maintenance.message || '').slice(0, 300)
      };
      if (saved.update) appState.update = {
        on: Boolean(saved.update.on),
        minVersionCode: Math.max(parseInt(saved.update.minVersionCode || 0, 10) || 0, 0),
        message: String(saved.update.message || '').slice(0, 300)
      };
    }
  } catch (e) {
    console.error('could not read state file', e.message);
  }
}
let stateSaveTimer = null;
function scheduleStateSave() {
  if (stateSaveTimer) return;
  stateSaveTimer = setTimeout(() => {
    stateSaveTimer = null;
    try {
      fs.mkdirSync(DATA_DIR, { recursive: true });
      fs.writeFileSync(STATE_FILE, JSON.stringify(appState), 'utf8');
    } catch (e) {
      console.error('could not write state file', e.message);
    }
  }, 1000);
}
loadAppState();

function publicStatus() {
  return {
    ok: true,
    maintenance: { on: appState.maintenance.on, message: appState.maintenance.message },
    update: {
      on: appState.update.on,
      minVersionCode: appState.update.minVersionCode,
      message: appState.update.message
    }
  };
}

// ---------- أدوات ----------

function difficultyForLevel(level) {
  if (level <= 5) return 'easy';
  if (level <= 12) return 'medium';
  return 'hard';
}

function shuffle(list) {
  const copy = list.slice();
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

/** خلط الاختيارات مع تصحيح موضع الإجابة الصحيحة */
function withShuffledChoices(q) {
  const correctText = q.choices[q.answer];
  const mixed = shuffle(q.choices);
  return {
    id: q.id,
    question: q.question,
    choices: mixed,
    answer: mixed.indexOf(correctText),
    category: q.category || 'عام',
    difficulty: q.difficulty || 'easy'
  };
}

function todayKey() {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return y + '-' + m + '-' + d;
}

function dayNumber(key) {
  const [y, m, d] = key.split('-').map(Number);
  return Math.floor(Date.UTC(y, m - 1, d) / 86400000);
}

function send(res, status, body) {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Access-Control-Allow-Origin': '*',
    'Content-Length': Buffer.byteLength(text)
  });
  res.end(text);
}

function readBody(req, limitBytes = 4096) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limitBytes) {
        reject(new Error('body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {});
      } catch (e) {
        reject(new Error('invalid json'));
      }
    });
    req.on('error', reject);
  });
}

// حد بسيط للطلبات: 120 طلباً في الدقيقة لكل عنوان IP
const hits = new Map();
function rateLimited(ip) {
  const now = Date.now();
  const windowStart = now - 60000;
  const list = (hits.get(ip) || []).filter((t) => t > windowStart);
  list.push(now);
  hits.set(ip, list);
  if (hits.size > 5000) hits.clear();
  return list.length > 120;
}

// ---------- المنطق ----------

function handleQuestions(query, res) {
  const level = Math.min(Math.max(parseInt(query.level || '1', 10) || 1, 1), MAX_LEVEL);
  const count = Math.min(Math.max(parseInt(query.count || '10', 10) || 10, 1), 20);
  const wanted = difficultyForLevel(level);
  let pool = BANK.filter((q) => q.difficulty === wanted);
  if (pool.length < count) pool = BANK.slice();
  const picked = shuffle(pool).slice(0, count).map(withShuffledChoices);
  send(res, 200, { level, difficulty: wanted, questions: picked });
}

function handleDaily(res) {
  if (!BANK.length) return send(res, 503, { error: 'no_questions' });
  const key = todayKey();
  const index = ((dayNumber(key) % BANK.length) + BANK.length) % BANK.length;
  // ترتيب ثابت لكل الأسئلة في نفس اليوم
  const q = BANK[index];
  const correctText = q.choices[q.answer];
  const mixed = shuffle(q.choices);
  send(res, 200, {
    date: key,
    question: {
      id: q.id,
      question: q.question,
      choices: mixed,
      answer: mixed.indexOf(correctText),
      category: q.category || 'عام',
      difficulty: q.difficulty || 'easy'
    }
  });
}

function shortId(playerId) {
  return String(playerId).replace(/-/g, '').slice(0, 9).toLowerCase();
}

function handleLeaderboard(query, res) {
  const limit = Math.min(Math.max(parseInt(query.limit || '20', 10) || 20, 1), 100);
  const rows = Object.keys(scores)
    .map((id) => ({
      playerId: id,
      shortId: shortId(id),
      name: scores[id].name || 'لاعب',
      score: scores[id].total || 0,
      level: scores[id].level || 1
    }))
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map((row, i) => ({ ...row, rank: i + 1 }));
  send(res, 200, { entries: rows, totalPlayers: Object.keys(scores).length });
}

async function handleScore(req, res) {
  let body;
  try {
    body = await readBody(req);
  } catch (e) {
    return send(res, 400, { error: 'bad_request' });
  }
  const playerId = String(body.playerId || '').slice(0, 64);
  if (!playerId) return send(res, 400, { error: 'missing_player' });

  const name = String(body.name || 'لاعب').replace(/[\r\n\t]/g, ' ').trim().slice(0, MAX_NAME) || 'لاعب';
  const score = Math.min(Math.max(parseInt(body.score || 0, 10) || 0, 0), MAX_ROUND_SCORE);
  const level = Math.min(Math.max(parseInt(body.level || 1, 10) || 1, 1), MAX_LEVEL);

  const current = scores[playerId] || { name, total: 0, best: 0, level: 1 };
  current.name = name;
  current.total = (current.total || 0) + score;
  current.best = Math.max(current.best || 0, score);
  current.level = Math.max(current.level || 1, level);
  current.updated = Date.now();
  scores[playerId] = current;
  scheduleSave();

  const sorted = Object.keys(scores)
    .map((id) => ({ id, total: scores[id].total || 0 }))
    .sort((a, b) => b.total - a.total);
  const rank = sorted.findIndex((row) => row.id === playerId) + 1;

  send(res, 200, { rank, totalPlayers: sorted.length, total: current.total, best: current.best, shortId: shortId(playerId) });
}


// ---------- وضع المطوّر ----------

const devAttempts = new Map(); // ip -> { count, resetAt }
const DEV_MAX_ATTEMPTS = 5;
const DEV_WINDOW_MS = 10 * 60 * 1000;

// يُحسب فقط الرمز الخاطئ؛ الأوامر الصحيحة غير محدودة
function devLimited(ip) {
  const entry = devAttempts.get(ip);
  return Boolean(entry && Date.now() < entry.resetAt && entry.count > DEV_MAX_ATTEMPTS);
}

function devRecordFailure(ip) {
  const now = Date.now();
  const entry = devAttempts.get(ip);
  if (!entry || now > entry.resetAt) {
    devAttempts.set(ip, { count: 1, resetAt: now + DEV_WINDOW_MS });
  } else {
    entry.count += 1;
  }
}

function sameSecret(a, b) {
  const left = Buffer.from(String(a), 'utf8');
  const right = Buffer.from(String(b), 'utf8');
  if (left.length !== right.length) return false;
  return crypto.timingSafeEqual(left, right);
}

// إيجاد لاعب بالمعرف الكامل أو بأول 6 أحرف منه (shortId)
function findPlayer(target) {
  const wanted = String(target || '').trim();
  if (!wanted) return { error: 'missing_target' };
  if (scores[wanted]) return { id: wanted };
  const wantedLower = wanted.toLowerCase();
  const matches = Object.keys(scores).filter((id) => shortId(id) === wantedLower);
  if (matches.length === 1) return { id: matches[0] };
  if (matches.length > 1) return { error: 'ambiguous_target', matches: matches.map((id) => ({ playerId: id, shortId: shortId(id), name: scores[id].name || 'لاعب' })) };
  return { error: 'player_not_found' };
}

function playerEntry(id) {
  const s = scores[id] || {};
  return { playerId: id, shortId: shortId(id), name: s.name || 'لاعب', total: s.total || 0, level: s.level || 1 };
}

// فحص رمز المطوّر: يردّ بالخطأ ويعيد null عند الفشل، وإلا يعيد جسم الطلب
async function devGuard(req, res, ip) {
  if (!DEV_CODE) {
    send(res, 200, { ok: false, error: 'dev_disabled' });
    return null;
  }
  if (devLimited(ip)) {
    send(res, 200, { ok: false, error: 'too_many_attempts' });
    return null;
  }
  let body;
  try {
    body = await readBody(req);
  } catch (e) {
    send(res, 400, { ok: false, error: 'bad_request' });
    return null;
  }
  const code = String(body.code || '').trim();
  if (!code || !sameSecret(code, DEV_CODE)) {
    devRecordFailure(ip);
    send(res, 200, { ok: false, error: 'wrong_code' });
    return null;
  }
  return body;
}

async function handleDevCommand(req, res, pathname, ip) {
  const body = await devGuard(req, res, ip);
  if (!body) return;

  if (pathname === '/api/dev/state') {
    return send(res, 200, { ok: true, state: publicStatus(), players: Object.keys(scores).length });
  }

  if (pathname === '/api/dev/maintenance') {
    appState.maintenance = {
      on: Boolean(body.on),
      message: String(body.message || '').slice(0, 300)
    };
    scheduleStateSave();
    return send(res, 200, { ok: true, maintenance: appState.maintenance });
  }

  if (pathname === '/api/dev/update') {
    appState.update = {
      on: Boolean(body.on),
      minVersionCode: Math.max(parseInt(body.minVersionCode || 0, 10) || 0, 0),
      message: String(body.message || '').slice(0, 300)
    };
    scheduleStateSave();
    return send(res, 200, { ok: true, update: appState.update });
  }

  if (pathname === '/api/dev/points' || pathname === '/api/dev/setpoints') {
    const found = findPlayer(body.target);
    if (found.error) return send(res, 200, { ok: false, error: found.error, matches: found.matches });
    const current = scores[found.id];
    if (pathname === '/api/dev/points') {
      const delta = Math.max(Math.min(parseInt(body.delta || 0, 10) || 0, 1000000), -1000000);
      current.total = Math.max((current.total || 0) + delta, 0);
    } else {
      const total = Math.max(Math.min(parseInt(body.total || 0, 10) || 0, 100000000), 0);
      current.total = total;
    }
    current.updated = Date.now();
    scheduleSave();
    return send(res, 200, { ok: true, player: playerEntry(found.id) });
  }

  if (pathname === '/api/dev/reset-leaderboard') {
    scores = {};
    scheduleSave();
    return send(res, 200, { ok: true, totalPlayers: 0 });
  }

  return send(res, 404, { ok: false, error: 'not_found' });
}

// ---------- غرف اللعب الجماعي ----------

function readBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
      if (raw.length > 64 * 1024) {
        reject(new Error('body_too_large'));
        req.destroy();
      }
    });
    req.on('end', () => {
      try {
        resolve(raw ? JSON.parse(raw) : {});
      } catch (e) {
        reject(new Error('bad_json'));
      }
    });
    req.on('error', reject);
  });
}

async function handleRoom(req, res, pathname, query) {
  if (pathname === '/api/room/state') {
    const room = rooms.getRoom(query.code);
    if (!room) return send(res, 404, { error: 'room_not_found' });
    return send(res, 200, { state: rooms.publicState(room, query.playerId || '') });
  }

  const body = await readBody(req);
  const playerId = String(body.playerId || req.headers['x-player-id'] || '').trim();
  if (!playerId) return send(res, 400, { error: 'missing_player' });

  if (pathname === '/api/room/create') {
    const room = rooms.createRoom(BANK, playerId, body.name);
    return send(res, 200, { state: rooms.publicState(room, playerId) });
  }

  if (pathname === '/api/room/join') {
    const result = rooms.joinRoom(body.code, playerId, body.name);
    if (result.error) return send(res, result.error === 'room_full' ? 409 : 404, { error: result.error });
    return send(res, 200, { state: rooms.publicState(result.room, playerId) });
  }

  if (pathname === '/api/room/answer') {
    const room = rooms.getRoom(body.code);
    if (!room) return send(res, 404, { error: 'room_not_found' });
    const result = rooms.answer(room, playerId, body.questionIndex, body.choice);
    if (result.error) return send(res, 409, { error: result.error });
    return send(res, 200, { state: rooms.publicState(room, playerId) });
  }

  if (pathname === '/api/room/powerup') {
    const room = rooms.getRoom(body.code);
    if (!room) return send(res, 404, { error: 'room_not_found' });
    const result = rooms.powerup(room, playerId, body.kind);
    if (result.error) return send(res, 409, { error: result.error });
    return send(res, 200, { state: rooms.publicState(room, playerId), kind: result.kind });
  }

  if (pathname === '/api/room/leave') {
    const room = rooms.getRoom(body.code);
    if (!room) return send(res, 200, { ok: true });
    rooms.leave(room, playerId);
    return send(res, 200, { ok: true });
  }

  return send(res, 404, { error: 'not_found' });
}

// ---------- السيرفر ----------

const server = http.createServer(async (req, res) => {
  const parsed = url.parse(req.url, true);
  const pathname = parsed.pathname;
  const ip = (req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').toString().split(',')[0].trim();

  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type,X-Player-Id'
    });
    return res.end();
  }

  if (rateLimited(ip)) return send(res, 429, { error: 'too_many_requests' });

  // بوابة الصيانة: توقف كل الخدمات ما عدا الصحة والحالة وأوامر المطوّر
  const maintenanceExempt = pathname === '/api/health' || pathname === '/api/status' ||
    pathname.indexOf('/api/dev/') === 0 || pathname === '/' || pathname === '/index.html';
  if (appState.maintenance.on && pathname.indexOf('/api/') === 0 && !maintenanceExempt) {
    return send(res, 503, { error: 'maintenance', message: appState.maintenance.message || 'التطبيق متوقف مؤقتاً للصيانة' });
  }

  try {
    if (pathname === '/api/health') {
      return send(res, 200, {
        ok: true,
        questions: BANK.length,
        players: Object.keys(scores).length,
        devUnlock: Boolean(DEV_CODE)
      });
    }
    if (pathname === '/api/status' && req.method === 'GET') {
      return send(res, 200, publicStatus());
    }
    if (pathname === '/api/questions' && req.method === 'GET') {
      return handleQuestions(parsed.query, res);
    }
    if (pathname === '/api/daily' && req.method === 'GET') {
      return handleDaily(res);
    }
    if (pathname === '/api/leaderboard' && req.method === 'GET') {
      return handleLeaderboard(parsed.query, res);
    }
    if (pathname === '/api/score' && req.method === 'POST') {
      return await handleScore(req, res);
    }
    if (pathname === '/api/dev/unlock' && req.method === 'POST') {
      if (!DEV_CODE) return send(res, 200, { ok: false, error: 'dev_disabled' });
      if (devLimited(ip)) return send(res, 200, { ok: false, error: 'too_many_attempts' });
      const body = await readBody(req);
      const code = String(body.code || '').trim();
      if (code && sameSecret(code, DEV_CODE)) return send(res, 200, { ok: true });
      devRecordFailure(ip);
      return send(res, 200, { ok: false, error: 'wrong_code' });
    }
    if (pathname.indexOf('/api/dev/') === 0 && req.method === 'POST') {
      return await handleDevCommand(req, res, pathname, ip);
    }
    if (pathname.indexOf('/api/room/') === 0) {
      return await handleRoom(req, res, pathname, parsed.query);
    }
    if (pathname === '/' || pathname === '/index.html') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(
        '<html dir="rtl"><body style="font-family:sans-serif;background:#0b2545;color:#fff;padding:40px">' +
        '<h1>سيرفر تحدي المعلومات يعمل</h1>' +
        '<p>عدد الأسئلة: ' + BANK.length + '</p>' +
        '<p>نقاط النهاية: /api/health , /api/status , /api/questions , /api/daily , /api/leaderboard , /api/score</p>' +
        '<p>الغرف: /api/room/create , /api/room/join , /api/room/state , /api/room/answer , /api/room/powerup , /api/room/leave</p>' +
        '</body></html>'
      );
    }
    return send(res, 404, { error: 'not_found' });
  } catch (e) {
    console.error('error', e);
    return send(res, 500, { error: 'server_error' });
  }
});

server.listen(PORT, () => {
  console.log('trivia server listening on port ' + PORT);
});
