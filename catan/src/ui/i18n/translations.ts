import type {
  BotDifficulty,
  ClassicDevCardType,
  GameMode,
  ImprovementTrack,
  MapPreset,
  PlayerColor,
  ProgressCardType,
  TradeableCard,
} from '../../engine/types';

export type Lang = 'he' | 'en';

export const CARD_EMOJI: Record<TradeableCard, string> = {
  wood: '🌲',
  brick: '🧱',
  sheep: '🐑',
  wheat: '🌾',
  ore: '⛰️',
  cloth: '🧵',
  coin: '🪙',
  paper: '📜',
};

export const CARD_COLORS: Record<TradeableCard, string> = {
  wood: '#2f7a3e',
  brick: '#c25432',
  sheep: '#7db844',
  wheat: '#e0a92b',
  ore: '#6a7482',
  cloth: '#d97706',
  coin: '#2563eb',
  paper: '#16a34a',
};

interface Dict {
  appTitle: string;
  appSubtitle: string;
  continueGame: string;
  newGame: string;
  howToPlay: string;
  stats: string;
  settings: string;
  installApp: string;
  deleteSaveConfirm: string;
  turn: string;
  vp: string;
  back: string;
  close: string;
  cancel: string;
  confirm: string;
  startGame: string;
  playAgain: string;
  mainMenu: string;
  rollDice: string;
  endTurn: string;
  undo: string;
  build: string;
  trade: string;
  upgrades: string;
  knights: string;
  cards: string;
  rules: string;
  log: string;
  pause: string;
  saveAndExit: string;
  bank: string;
  players: string;
  youGive: string;
  youWant: string;
  proposeTrade: string;
  tradeWithBank: string;
  accept: string;
  decline: string;
  counterOffer: string;
  muteTradesTurn: string;
  incomingTrade: string;
  selectCardsToDiscard: string;
  moveRobberPrompt: string;
  stealCardPrompt: string;
  aqueductPrompt: string;
  pillagePrompt: string;
  barbarianTiePrompt: string;
  discardProgressPrompt: string;
  displaceKnightPrompt: string;
  placeFreeRoadPrompt: string;
  setupSettlementPrompt: string;
  setupCityPrompt: string;
  setupRoadPrompt: string;
  diplomatRoadPrompt: string;
  weddingGivePrompt: string;
  deserterRemovePrompt: string;
  deserterPlacePrompt: string;
  commercialHarborOfferPrompt: string;
  commercialHarborRespPrompt: string;
  skip: string;
  barbarians: string;
  activeKnights: string;
  totalCities: string;
  defended: string;
  danger: string;
  longestRoad: string;
  largestArmy: string;
  merchant: string;
  metropolis: string;
  locked: string;
  gameMode: string;
  classicMode: string;
  classicDesc: string;
  ckMode: string;
  ckDesc: string;
  playersSetup: string;
  addBot: string;
  removeBot: string;
  human: string;
  bot: string;
  setAllBots: string;
  advancedSettings: string;
  mapPreset: string;
  friendlyRobber: string;
  friendlyRobberDesc: string;
  vpTarget: string;
  botSpeed: string;
  speedSlow: string;
  speedNormal: string;
  speedFast: string;
  language: string;
  sound: string;
  highlightLegal: string;
  keepScreenAwake: string;
  exportSave: string;
  importSave: string;
  importSuccess: string;
  importFailed: string;
  victoryTitle: string;
  diceDistribution: string;
  vpBreakdown: string;
  gamesPlayed: string;
  wins: string;
  winRate: string;
  noStatsYet: string;
  pieceInventory: string;
  road: string;
  settlement: string;
  city: string;
  cityWall: string;
  devCard: string;
  basicKnight: string;
  activateKnight: string;
  promoteKnight: string;
  moveKnight: string;
  chaseRobber: string;
  cannotActSameTurn: string;
  needFortress: string;
  alreadyPromoted: string;
  playCard: string;
  searchCards: string;
  all: string;
  rulesTabs: {
    quickstart: string;
    costs: string;
    barbarians: string;
    upgrades: string;
    glossary: string;
  };
  modes: Record<GameMode, string>;
  difficulties: Record<BotDifficulty, string>;
  mapPresets: Record<MapPreset, string>;
  colors: Record<PlayerColor, string>;
  cardNames: Record<TradeableCard, string>;
  tracks: Record<ImprovementTrack, string>;
  classicCards: Record<ClassicDevCardType, { name: string; desc: string }>;
  progressCards: Record<ProgressCardType, { name: string; desc: string }>;
  trackLevels: Record<ImprovementTrack, string[]>;
  logs: Record<string, string>;
}

export const TRANSLATIONS: Record<Lang, Dict> = {
  he: {
    appTitle: 'קטאן – ערים ואבירים',
    appSubtitle: 'Classic & Cities & Knights',
    continueGame: 'המשך משחק',
    newGame: 'משחק חדש',
    howToPlay: 'הוראות וחוקים',
    stats: 'סטטיסטיקות',
    settings: 'הגדרות',
    installApp: 'התקן אפליקציה',
    deleteSaveConfirm: 'למחוק את המשחק השמור?',
    turn: 'תור',
    vp: 'נק׳',
    back: 'חזרה',
    close: 'סגור',
    cancel: 'ביטול',
    confirm: 'אישור',
    startGame: 'התחל משחק',
    playAgain: 'משחק חוזר',
    mainMenu: 'תפריט ראשי',
    rollDice: 'הטל קוביות',
    endTurn: 'סיים תור',
    undo: 'בטל',
    build: 'בנייה',
    trade: 'סחר',
    upgrades: 'שדרוגים',
    knights: 'אבירים',
    cards: 'קלפים',
    rules: 'חוקים',
    log: 'יומן',
    pause: 'תפריט',
    saveAndExit: 'שמור וצא לתפריט',
    bank: 'בנק / נמל',
    players: 'שחקנים',
    youGive: 'אתה נותן',
    youWant: 'אתה מבקש',
    proposeTrade: 'שלח הצעה',
    tradeWithBank: 'בצע סחר עם הבנק',
    accept: 'קבל',
    decline: 'דחה',
    counterOffer: 'הצעה נגדית',
    muteTradesTurn: 'השתק הצעות לתור זה',
    incomingTrade: 'הצעת סחר נכנסת',
    selectCardsToDiscard: 'בחר קלפים לזריקה',
    moveRobberPrompt: 'בחר משושה להזזת השודד',
    stealCardPrompt: 'בחר שחקן לגנוב ממנו קלף',
    aqueductPrompt: 'אמת מים (Aqueduct): בחר משאב חופשי מהבנק',
    pillagePrompt: 'הברברים ניצחו! בחר עיר להריסה',
    barbarianTiePrompt: 'תיקו בהגנה על קטאן! בחר חפיסת קלף פיתוח',
    discardProgressPrompt: 'יש לך מעל 4 קלפי פיתוח – בחר קלף לזריקה',
    displaceKnightPrompt: 'האביר שלך נעקר! בחר צומת פנוי להזזה',
    placeFreeRoadPrompt: 'בחר צלע לבניית דרך חינם',
    setupSettlementPrompt: 'הצבת פתיחה: בחר צומת לבניית כפר',
    setupCityPrompt: 'הצבת פתיחה (סבב 2): בחר צומת לבניית עיר',
    setupRoadPrompt: 'הצבת פתיחה: בחר צלע לדרך צמודה',
    diplomatRoadPrompt: 'דיפלומט: בחר צלע להצבה מחדש של הדרך שלך',
    weddingGivePrompt: 'חתונה: בחר קלפים למסירה',
    deserterRemovePrompt: 'עריק: בחר אביר שלך להסרה מהלוח',
    deserterPlacePrompt: 'עריק: בחר צומת פנוי להצבת האביר החדש שלך',
    commercialHarborOfferPrompt: 'נמל מסחרי: בחר משאב להציע ליריב (או דלג)',
    commercialHarborRespPrompt: 'נמל מסחרי: בחר סחורה למסור תמורת המשאב',
    skip: 'דלג',
    barbarians: 'ברברים',
    activeKnights: 'אבירים',
    totalCities: 'ערים',
    defended: 'מוגן',
    danger: 'סכנה!',
    longestRoad: 'הדרך הארוכה',
    largestArmy: 'הצבא הגדול',
    merchant: 'סוחר',
    metropolis: 'מטרופולין',
    locked: 'נעול',
    gameMode: 'מצב משחק',
    classicMode: 'קטאן קלאסי',
    classicDesc: 'יעד 10 נק׳ • קלפי פיתוח קלאסיים • הצבא הגדול',
    ckMode: 'ערים ואבירים',
    ckDesc: 'יעד 13 נק׳ • סחורות, אבירים, חומות, שדרוגים וברברים',
    playersSetup: 'שחקנים ובוטים',
    addBot: 'הוסף שחקן 4',
    removeBot: 'שחק עם 3 שחקנים',
    human: 'אנושי',
    bot: 'בוט',
    setAllBots: 'החל על כל הבוטים:',
    advancedSettings: 'הגדרות מתקדמות',
    mapPreset: 'סוג מפה',
    friendlyRobber: 'שודד ידידותי (Friendly Robber)',
    friendlyRobberDesc: 'אין להציב שודד על שחקן עם מעט נקודות בתחילת המשחק',
    vpTarget: 'יעד נקודות לניצחון',
    botSpeed: 'מהירות תורות בוטים',
    speedSlow: 'איטי',
    speedNormal: 'רגיל',
    speedFast: 'מהיר',
    language: 'שפה',
    sound: 'אפקטי סאונד',
    highlightLegal: 'הדגשת מהלכים חוקיים',
    keepScreenAwake: 'שמור מסך דולק (Wake Lock)',
    exportSave: 'ייצוא שמירה (JSON)',
    importSave: 'ייבוא שמירה',
    importSuccess: 'השמירה נטענה בהצלחה!',
    importFailed: 'קובץ השמירה אינו תקין.',
    victoryTitle: 'ניצחון!',
    diceDistribution: 'התפלגות קוביות',
    vpBreakdown: 'פירוט נקודות ניצחון',
    gamesPlayed: 'משחקים',
    wins: 'ניצחונות',
    winRate: 'אחוז ניצחון',
    noStatsYet: 'עדיין אין משחקים שהושלמו.',
    pieceInventory: 'מלאי כלים פנוי',
    road: 'דרך',
    settlement: 'כפר',
    city: 'עיר',
    cityWall: 'חומת עיר',
    devCard: 'קלף פיתוח',
    basicKnight: 'אביר בסיסי',
    activateKnight: 'הפעל אביר',
    promoteKnight: 'שדרג אביר',
    moveKnight: 'הזז / עקור',
    chaseRobber: 'גרש שודד',
    cannotActSameTurn: 'לא ניתן לפעול באותו תור שבו הופעל',
    needFortress: 'דורש מצודה (פוליטיקה רמה 3)',
    alreadyPromoted: 'שודרג כבר בתור זה',
    playCard: 'שחק קלף',
    searchCards: 'חפש קלף לפי שם...',
    all: 'הכל',
    rulesTabs: {
      quickstart: 'איך משחקים',
      costs: 'עלויות',
      barbarians: 'ברברים ואבירים',
      upgrades: 'שדרוגים',
      glossary: 'קלפים',
    },
    modes: {
      CLASSIC: 'קטאן קלאסי',
      CITIES_AND_KNIGHTS: 'ערים ואבירים',
    },
    difficulties: {
      easy: 'קל',
      medium: 'בינוני',
      hard: 'קשה',
    },
    mapPresets: {
      BALANCED: 'מאוזנת (מומלץ)',
      RANDOM: 'אקראית מלאה',
      CLASSIC_BEGINNER: 'מפת פתיחה קלאסית',
    },
    colors: {
      red: 'אדום',
      blue: 'כחול',
      orange: 'כתום',
      white: 'לבן',
    },
    cardNames: {
      wood: 'עץ',
      brick: 'לבנים',
      sheep: 'צמר',
      wheat: 'חיטה',
      ore: 'מחצב',
      cloth: 'בד',
      coin: 'מטבע',
      paper: 'נייר',
    },
    tracks: {
      trade: 'סחר',
      politics: 'פוליטיקה',
      science: 'מדע',
    },
    classicCards: {
      knight: { name: 'אביר', desc: 'הזז את השודד וגנוב קלף מיריב צמוד. תורם לצבא הגדול (3+).' },
      victory_point: { name: 'נקודת ניצחון', desc: '+1 נקודת ניצחון מוסתרת.' },
      road_building: { name: 'סלילת דרכים', desc: 'בנה עד 2 דרכים בחינם.' },
      year_of_plenty: { name: 'שנת שפע', desc: 'קח 2 משאבים לבחירתך מהבנק.' },
      monopoly: { name: 'מונופול', desc: 'בחר משאב – כל היריבים מוסרים את כל העותקים שלו.' },
    },
    progressCards: {
      merchant: { name: 'סוחר (Merchant)', desc: 'הצב את הסוחר על משושה שלך (+1 נק׳ וסחר 2:1 במשאב המשושה).' },
      resource_monopoly: { name: 'מונופול משאבים', desc: 'בחר משאב – כל יריב מוסר עד 2 קלפים ממנו.' },
      commercial_harbor: { name: 'נמל מסחרי', desc: 'הצע משאב לכל יריב תמורת סחורה לפי בחירתו.' },
      master_merchant: { name: 'רב-סוחר', desc: 'בחר יריב עם יותר נק׳ ממך וקח 2 קלפים מידו.' },
      merchant_fleet: { name: 'צי סוחר', desc: 'עד סוף התור: סחר 2:1 בבנק במשאב או סחורה אחת.' },
      trade_monopoly: { name: 'מונופול סחורות', desc: 'בחר סחורה – כל יריב מוסר עד 1 קלף ממנה.' },
      spy: { name: 'מרגל (Spy)', desc: 'גנוב קלף פיתוח אחד מידו של יריב.' },
      bishop: { name: 'בישוף (Bishop)', desc: 'הזז את השודד (גם לפני התקפה ראשונה) וגנוב קלף מכל יריב צמוד.' },
      deserter: { name: 'עריק (Deserter)', desc: 'יריב מסיר אביר אחד שלו ואתה מציב אביר דומה על רשת הדרכים שלך.' },
      diplomat: { name: 'דיפלומט', desc: 'הסר דרך פתוחה אחת של יריב, או העבר דרך פתוחה שלך למקום אחר.' },
      intrigue: { name: 'מזימה (Intrigue)', desc: 'עקור אביר יריב שצמוד לרשת הדרכים שלך.' },
      saboteur: { name: 'חבלן (Saboteur)', desc: 'כל יריב בעל נק׳ שוות או גבוהות משלך זורק חצי מקלפיו.' },
      warlord: { name: 'מצביא (Warlord)', desc: 'הפעל את כל האבירים הלא-פעילים שלך בחינם.' },
      wedding: { name: 'חתונה (Wedding)', desc: 'כל יריב עם יותר נק׳ ממך מוסר לך 2 קלפים לבחירתו.' },
      constitution: { name: 'חוקה (Constitution)', desc: 'משוחק אוטומטית עם השליפה: +1 נקודת ניצחון.' },
      alchemist: { name: 'אלכימאי', desc: 'משוחק לפני ההטלה בלבד: בחר את תוצאת 2 קוביות המספרים.' },
      crane: { name: 'מנוף (Crane)', desc: 'שדרוג עיר אחד בתור זה עולה סחורה אחת פחות.' },
      inventor: { name: 'ממציא (Inventor)', desc: 'החלף 2 אסימוני מספרים על הלוח (לא 2, 6, 8, 12).' },
      irrigation: { name: 'השקיה', desc: 'קבל 2 חיטה על כל משושה שדות שצמוד לבניין שלך.' },
      medicine: { name: 'רפואה (Medicine)', desc: 'בניית עיר בתור זה עולה 2 מחצב + 1 חיטה בלבד.' },
      mining: { name: 'כרייה (Mining)', desc: 'קבל 2 מחצב על כל משושה הרים שצמוד לבניין שלך.' },
      road_building_ck: { name: 'סלילת דרכים', desc: 'בנה עד 2 דרכים בחינם.' },
      smith: { name: 'נפח (Smith)', desc: 'שדרג עד 2 אבירים רמה אחת בחינם.' },
      engineer: { name: 'מהנדס (Engineer)', desc: 'בנה חומת עיר אחת בחינם.' },
      printer: { name: 'דפוס (Printer)', desc: 'משוחק אוטומטית עם השליפה: +1 נקודת ניצחון.' },
    },
    trackLevels: {
      trade: ['ללא', 'שוק', 'בית מסחר', 'גילדת סוחרים (2:1)', 'בנק', 'בורסה גדולה'],
      politics: ['ללא', 'בית עירייה', 'כנסייה', 'מצודה (אביר 3)', 'קתדרלה', 'אספה עליונה'],
      science: ['ללא', 'מנזר', 'ספרייה', 'אמת מים (משאב חופשי)', 'תיאטרון', 'אוניברסיטה'],
    },
    logs: {
      'log.gameStarted': 'המשחק התחיל!',
      'log.setupSettlement': 'הציב כפר פתיחה',
      'log.setupCity': 'הציב עיר פתיחה',
      'log.setupComplete': 'שלב הפתיחה הסתיים – מתחילים לשחק!',
      'log.rollDice': 'הטיל קוביות',
      'log.barbarianAdvance': 'ספינת הברברים התקדמה',
      'log.barbarianAttack': 'התקפת ברברים!',
      'log.barbarianDefender': 'זכה בתואר מגן קטאן (+1 נק׳)!',
      'log.barbarianDefenderTie': 'תיקו בהגנה על קטאן – שליפת קלפי פיתוח',
      'log.barbarianPillage': 'איבד עיר לברברים',
      'log.barbarianPillageWall': 'איבד עיר וחומת עיר לברברים',
      'log.barbarianNoVulnerableCities': 'אין ערים פגיעות – הברברים נהדפו',
      'log.robberDormant': 'יצא 7 – השודד אינו זז לפני התקפת הברברים הראשונה',
      'log.robberMoved': 'הזיז את השודד',
      'log.stealCard': 'גנב קלף',
      'log.discarded': 'זרק קלפים',
      'log.buildRoad': 'בנה דרך',
      'log.buildSettlement': 'בנה כפר',
      'log.buildCity': 'שדרג לעיר',
      'log.buildCityWall': 'בנה חומת עיר',
      'log.buyClassicDev': 'קנה קלף פיתוח',
      'log.playClassicDev': 'שיחק קלף פיתוח',
      'log.upgradeCity': 'שדרג מסלול עיר',
      'log.metropolisPlaced': 'קיבל מטרופולין (+2 נק׳)!',
      'log.metropolisStolen': 'גנב מטרופולין ברמה 5 (+2 נק׳)!',
      'log.buildKnight': 'גייס אביר',
      'log.activateKnight': 'הפעיל אביר',
      'log.promoteKnight': 'שדרג אביר',
      'log.moveKnight': 'הזיז אביר',
      'log.displaceKnight': 'עקר אביר יריב!',
      'log.chaseRobber': 'גירש את השודד עם אביר',
      'log.tradeBank': 'סחר עם הבנק',
      'log.tradeAccepted': 'קיבל הצעת סחר',
      'log.tradeDeclined': 'דחה הצעת סחר',
      'log.progressDraw': 'שלף קלף פיתוח',
      'log.progressPlay': 'שיחק קלף פיתוח',
      'log.progressImmediateVp': 'שלף קלף נקודת ניצחון (+1 נק׳)!',
      'log.progressDiscard': 'זרק קלף פיתוח עודף',
      'log.aqueduct': 'קיבל משאב מאמת המים',
      'log.bankShortage': 'מחסור בקופת הבנק',
      'log.victory': 'ניצח במשחק!',
    },
  },
  en: {
    appTitle: 'Catan – Cities & Knights',
    appSubtitle: 'Classic & Cities & Knights',
    continueGame: 'Continue Game',
    newGame: 'New Game',
    howToPlay: 'How to Play & Rules',
    stats: 'Statistics',
    settings: 'Settings',
    installApp: 'Install App',
    deleteSaveConfirm: 'Delete saved game?',
    turn: 'Turn',
    vp: 'VP',
    back: 'Back',
    close: 'Close',
    cancel: 'Cancel',
    confirm: 'Confirm',
    startGame: 'Start Game',
    playAgain: 'Play Again',
    mainMenu: 'Main Menu',
    rollDice: 'Roll Dice',
    endTurn: 'End Turn',
    undo: 'Undo',
    build: 'Build',
    trade: 'Trade',
    upgrades: 'Upgrades',
    knights: 'Knights',
    cards: 'Cards',
    rules: 'Rules',
    log: 'Log',
    pause: 'Menu',
    saveAndExit: 'Save & Exit',
    bank: 'Bank / Harbor',
    players: 'Players',
    youGive: 'You Give',
    youWant: 'You Want',
    proposeTrade: 'Send Offer',
    tradeWithBank: 'Trade with Bank',
    accept: 'Accept',
    decline: 'Decline',
    counterOffer: 'Counter-Offer',
    muteTradesTurn: 'Mute offers this turn',
    incomingTrade: 'Incoming Trade Offer',
    selectCardsToDiscard: 'Select cards to discard',
    moveRobberPrompt: 'Select a hex to move the Robber',
    stealCardPrompt: 'Choose a player to steal a card from',
    aqueductPrompt: 'Aqueduct: Choose 1 free resource from the bank',
    pillagePrompt: 'Barbarians won! Choose a city to pillage',
    barbarianTiePrompt: 'Tie for Defender! Choose a Progress Card deck',
    discardProgressPrompt: 'Over 4 progress cards – select one to discard',
    displaceKnightPrompt: 'Your knight was displaced! Choose an open vertex',
    placeFreeRoadPrompt: 'Choose an edge for your free road',
    setupSettlementPrompt: 'Setup: Place your Settlement',
    setupCityPrompt: 'Setup (Round 2): Place your starting City',
    setupRoadPrompt: 'Setup: Place an adjacent Road',
    diplomatRoadPrompt: 'Diplomat: Choose an edge to relocate your road',
    weddingGivePrompt: 'Wedding: Choose cards to give',
    deserterRemovePrompt: 'Deserter: Choose one of your knights to remove',
    deserterPlacePrompt: 'Deserter: Choose a vertex to place your knight',
    commercialHarborOfferPrompt: 'Commercial Harbor: Offer a resource (or skip)',
    commercialHarborRespPrompt: 'Commercial Harbor: Choose a commodity to give',
    skip: 'Skip',
    barbarians: 'Barbarians',
    activeKnights: 'Knights',
    totalCities: 'Cities',
    defended: 'Defended',
    danger: 'Danger!',
    longestRoad: 'Longest Road',
    largestArmy: 'Largest Army',
    merchant: 'Merchant',
    metropolis: 'Metropolis',
    locked: 'Locked',
    gameMode: 'Game Mode',
    classicMode: 'Classic Catan',
    classicDesc: '10 VP target • Classic Dev Cards • Largest Army',
    ckMode: 'Cities & Knights',
    ckDesc: '13 VP target • Commodities, Knights, Walls, Upgrades & Barbarians',
    playersSetup: 'Players & Bots',
    addBot: 'Add 4th Player',
    removeBot: 'Play 3 Players',
    human: 'Human',
    bot: 'Bot',
    setAllBots: 'Set all bots:',
    advancedSettings: 'Advanced Settings',
    mapPreset: 'Map Generator',
    friendlyRobber: 'Friendly Robber',
    friendlyRobberDesc: 'Cannot place robber on players with low VP early on',
    vpTarget: 'Victory Points Target',
    botSpeed: 'Bot Turn Speed',
    speedSlow: 'Slow',
    speedNormal: 'Normal',
    speedFast: 'Fast',
    language: 'Language',
    sound: 'Sound Effects',
    highlightLegal: 'Highlight Legal Moves',
    keepScreenAwake: 'Keep Screen Awake',
    exportSave: 'Export Save (JSON)',
    importSave: 'Import Save',
    importSuccess: 'Save loaded successfully!',
    importFailed: 'Invalid save file.',
    victoryTitle: 'Victory!',
    diceDistribution: 'Dice Distribution',
    vpBreakdown: 'VP Breakdown',
    gamesPlayed: 'Games',
    wins: 'Wins',
    winRate: 'Win Rate',
    noStatsYet: 'No completed games yet.',
    pieceInventory: 'Piece Supply',
    road: 'Road',
    settlement: 'Settlement',
    city: 'City',
    cityWall: 'City Wall',
    devCard: 'Dev Card',
    basicKnight: 'Basic Knight',
    activateKnight: 'Activate',
    promoteKnight: 'Promote',
    moveKnight: 'Move / Displace',
    chaseRobber: 'Chase Robber',
    cannotActSameTurn: 'Cannot act on the turn activated',
    needFortress: 'Requires Fortress (Politics L3)',
    alreadyPromoted: 'Already promoted this turn',
    playCard: 'Play Card',
    searchCards: 'Search cards by name...',
    all: 'All',
    rulesTabs: {
      quickstart: 'Quick Start',
      costs: 'Costs',
      barbarians: 'Barbarians',
      upgrades: 'Upgrades',
      glossary: 'Cards',
    },
    modes: {
      CLASSIC: 'Classic Catan',
      CITIES_AND_KNIGHTS: 'Cities & Knights',
    },
    difficulties: {
      easy: 'Easy',
      medium: 'Medium',
      hard: 'Hard',
    },
    mapPresets: {
      BALANCED: 'Balanced (Recommended)',
      RANDOM: 'Full Random',
      CLASSIC_BEGINNER: 'Classic Beginner Map',
    },
    colors: {
      red: 'Red',
      blue: 'Blue',
      orange: 'Orange',
      white: 'White',
    },
    cardNames: {
      wood: 'Lumber',
      brick: 'Brick',
      sheep: 'Wool',
      wheat: 'Grain',
      ore: 'Ore',
      cloth: 'Cloth',
      coin: 'Coin',
      paper: 'Paper',
    },
    tracks: {
      trade: 'Trade',
      politics: 'Politics',
      science: 'Science',
    },
    classicCards: {
      knight: { name: 'Knight', desc: 'Move the robber and steal a card. Counts toward Largest Army (3+).' },
      victory_point: { name: 'Victory Point', desc: '+1 hidden Victory Point.' },
      road_building: { name: 'Road Building', desc: 'Build up to 2 roads for free.' },
      year_of_plenty: { name: 'Year of Plenty', desc: 'Take any 2 resources from the bank.' },
      monopoly: { name: 'Monopoly', desc: 'Name a resource; opponents give you all of theirs.' },
    },
    progressCards: {
      merchant: { name: 'Merchant', desc: 'Place on an adjacent land hex (+1 VP & 2:1 trade for that resource).' },
      resource_monopoly: { name: 'Resource Monopoly', desc: 'Name a resource; each opponent gives up to 2.' },
      commercial_harbor: { name: 'Commercial Harbor', desc: 'Offer 1 resource to each opponent for 1 commodity of their choice.' },
      master_merchant: { name: 'Master Merchant', desc: 'Pick an opponent with more VP and take 2 cards from their hand.' },
      merchant_fleet: { name: 'Merchant Fleet', desc: 'Until end of turn: 2:1 bank trade for 1 chosen resource or commodity.' },
      trade_monopoly: { name: 'Trade Monopoly', desc: 'Name a commodity; each opponent gives up to 1.' },
      spy: { name: 'Spy', desc: 'Steal 1 Progress Card from an opponent.' },
      bishop: { name: 'Bishop', desc: 'Move robber (even before 1st barbarian attack) and steal 1 from EVERY adjacent opponent.' },
      deserter: { name: 'Deserter', desc: 'Opponent removes 1 knight; you place a matching knight on your network.' },
      diplomat: { name: 'Diplomat', desc: 'Remove an open road (opponent removes it; yours can be relocated).' },
      intrigue: { name: 'Intrigue', desc: 'Displace an opponent knight adjacent to your roads.' },
      saboteur: { name: 'Saboteur', desc: 'Every opponent with VP >= yours discards half their hand.' },
      warlord: { name: 'Warlord', desc: 'Activate all your inactive knights for free.' },
      wedding: { name: 'Wedding', desc: 'Every opponent with more VP gives you 2 cards of their choice.' },
      constitution: { name: 'Constitution', desc: 'Auto-played immediately: +1 Victory Point.' },
      alchemist: { name: 'Alchemist', desc: 'Play BEFORE rolling: choose both number dice values.' },
      crane: { name: 'Crane', desc: 'Next city improvement this turn costs 1 fewer commodity.' },
      inventor: { name: 'Inventor', desc: 'Swap two number tokens (excluding 2, 6, 8, 12).' },
      irrigation: { name: 'Irrigation', desc: 'Gain 2 Grain per Fields hex adjacent to your buildings.' },
      medicine: { name: 'Medicine', desc: 'Next City upgrade this turn costs only 2 Ore + 1 Grain.' },
      mining: { name: 'Mining', desc: 'Gain 2 Ore per Mountains hex adjacent to your buildings.' },
      road_building_ck: { name: 'Road Building', desc: 'Build up to 2 roads for free.' },
      smith: { name: 'Smith', desc: 'Promote up to 2 knights by 1 level for free.' },
      engineer: { name: 'Engineer', desc: 'Build 1 City Wall for free.' },
      printer: { name: 'Printer', desc: 'Auto-played immediately: +1 Victory Point.' },
    },
    trackLevels: {
      trade: ['None', 'Market', 'Trading House', 'Merchant Guild (2:1)', 'Bank', 'Great Exchange'],
      politics: ['None', 'Town Hall', 'Church', 'Fortress (Mighty Knight)', 'Cathedral', 'High Assembly'],
      science: ['None', 'Abbey', 'Library', 'Aqueduct (Free Resource)', 'Theater', 'University'],
    },
    logs: {
      'log.gameStarted': 'Game started!',
      'log.setupSettlement': 'placed starting settlement',
      'log.setupCity': 'placed starting city',
      'log.setupComplete': 'Setup complete – let the game begin!',
      'log.rollDice': 'rolled dice',
      'log.barbarianAdvance': 'Barbarian ship advanced',
      'log.barbarianAttack': 'Barbarian Attack!',
      'log.barbarianDefender': 'earned Defender of Catan (+1 VP)!',
      'log.barbarianDefenderTie': 'Defender tie – tied players draw progress cards',
      'log.barbarianPillage': 'had a city pillaged',
      'log.barbarianPillageWall': 'had a walled city pillaged',
      'log.barbarianNoVulnerableCities': 'No vulnerable cities – barbarians repelled',
      'log.robberDormant': 'Rolled 7 – robber dormant before first barbarian attack',
      'log.robberMoved': 'moved the Robber',
      'log.stealCard': 'stole a card',
      'log.discarded': 'discarded cards',
      'log.buildRoad': 'built a Road',
      'log.buildSettlement': 'built a Settlement',
      'log.buildCity': 'upgraded to a City',
      'log.buildCityWall': 'built a City Wall',
      'log.buyClassicDev': 'bought a Dev Card',
      'log.playClassicDev': 'played a Dev Card',
      'log.upgradeCity': 'upgraded a City Track',
      'log.metropolisPlaced': 'claimed a Metropolis (+2 VP)!',
      'log.metropolisStolen': 'stole a Metropolis at Level 5 (+2 VP)!',
      'log.buildKnight': 'recruited a Knight',
      'log.activateKnight': 'activated a Knight',
      'log.promoteKnight': 'promoted a Knight',
      'log.moveKnight': 'moved a Knight',
      'log.displaceKnight': 'displaced an opponent Knight!',
      'log.chaseRobber': 'chased the Robber with a Knight',
      'log.tradeBank': 'traded with the Bank',
      'log.tradeAccepted': 'accepted trade offer',
      'log.tradeDeclined': 'declined trade offer',
      'log.progressDraw': 'drew a Progress Card',
      'log.progressPlay': 'played a Progress Card',
      'log.progressImmediateVp': 'drew a VP card (+1 VP)!',
      'log.progressDiscard': 'discarded excess Progress Card',
      'log.aqueduct': 'received Aqueduct resource',
      'log.bankShortage': 'Bank shortage occurred',
      'log.victory': 'won the game!',
    },
  },
};
