export type GameMode = 'CLASSIC' | 'CITIES_AND_KNIGHTS';
export type MapPreset = 'BALANCED' | 'RANDOM' | 'CLASSIC_BEGINNER';
export type PlayerColor = 'red' | 'blue' | 'orange' | 'white';
export type BotDifficulty = 'easy' | 'medium' | 'hard';
export type BotSpeed = 'slow' | 'normal' | 'fast';

export type ResourceType = 'wood' | 'brick' | 'sheep' | 'wheat' | 'ore';
export type CommodityType = 'cloth' | 'coin' | 'paper';
export type TradeableCard = ResourceType | CommodityType;
export type TerrainType = 'forest' | 'pasture' | 'fields' | 'hills' | 'mountains' | 'desert';
export type ImprovementTrack = 'trade' | 'politics' | 'science';
export type EventDieFace = 'barbarian' | 'trade' | 'politics' | 'science';

export type ClassicDevCardType =
  | 'knight'
  | 'victory_point'
  | 'road_building'
  | 'year_of_plenty'
  | 'monopoly';

export type ProgressCardType =
  // Trade (18)
  | 'merchant'
  | 'resource_monopoly'
  | 'commercial_harbor'
  | 'master_merchant'
  | 'merchant_fleet'
  | 'trade_monopoly'
  // Politics (18)
  | 'spy'
  | 'bishop'
  | 'deserter'
  | 'diplomat'
  | 'intrigue'
  | 'saboteur'
  | 'warlord'
  | 'wedding'
  | 'constitution'
  // Science (18)
  | 'alchemist'
  | 'crane'
  | 'inventor'
  | 'irrigation'
  | 'medicine'
  | 'mining'
  | 'road_building_ck'
  | 'smith'
  | 'engineer'
  | 'printer';

export type ResourceMap = Record<ResourceType, number>;
export type CommodityMap = Record<CommodityType, number>;
export type CardBag = Record<TradeableCard, number>;

export interface PlayerSetupConfig {
  id: string;
  name: string;
  color: PlayerColor;
  isBot: boolean;
  difficulty?: BotDifficulty;
}

export interface GameConfig {
  mode: GameMode;
  players: PlayerSetupConfig[];
  mapPreset: MapPreset;
  friendlyRobber: boolean;
  victoryPointsTarget: number;
  seed: number;
}

export interface HexTile {
  id: string; // e.g. "h:0,0"
  q: number;
  r: number;
  terrain: TerrainType;
  numberToken: number | null; // null for desert
  x: number;
  y: number;
  vertexIds: string[]; // 6 vertices in clockwise order
  edgeIds: string[]; // 6 edges in clockwise order
}

export interface Vertex {
  id: string;
  x: number;
  y: number;
  hexIds: string[];
  adjacentVertexIds: string[];
  adjacentEdgeIds: string[];
  portId: string | null;
}

export interface Edge {
  id: string;
  vertexIds: [string, string];
  hexIds: string[];
  x1: number;
  y1: number;
  x2: number;
  y2: number;
}

export type PortType = 'generic' | ResourceType;

export interface Port {
  id: string;
  type: PortType;
  ratio: 2 | 3;
  vertexIds: [string, string];
  edgeId: string;
  x: number;
  y: number;
  angle: number;
}

export interface Building {
  type: 'settlement' | 'city';
  ownerId: string;
  hasWall: boolean;
  metropolis: ImprovementTrack | null;
}

export interface Knight {
  id: string;
  ownerId: string;
  level: 1 | 2 | 3;
  active: boolean;
  vertexId: string;
  activatedThisTurn: boolean;
  promotedThisTurn: boolean;
  actedThisTurn: boolean;
}

export interface ClassicDevCardInstance {
  id: string;
  type: ClassicDevCardType;
  boughtTurn: number;
}

export interface ProgressCardInstance {
  id: string;
  type: ProgressCardType;
  deck: ImprovementTrack;
}

export interface PlayerState {
  id: string;
  name: string;
  color: PlayerColor;
  isBot: boolean;
  difficulty?: BotDifficulty;
  resources: ResourceMap;
  commodities: CommodityMap;
  classicDevCards: ClassicDevCardInstance[];
  playedClassicKnights: number;
  playedClassicDevThisTurn: boolean;
  progressCards: ProgressCardInstance[];
  cityImprovements: Record<ImprovementTrack, number>; // 0..5
  defenderOfCatanPoints: number;
  revealedProgressVp: number; // Constitution / Printer
  tradesOfferedThisTurn: number;
  rejectedTradeSignatures: string[];
  tradeMutedThisTurn?: boolean;
}

export interface BoardState {
  hexes: Record<string, HexTile>;
  hexOrder: string[];
  vertices: Record<string, Vertex>;
  vertexOrder: string[];
  edges: Record<string, Edge>;
  edgeOrder: string[];
  ports: Record<string, Port>;
  portOrder: string[];
  buildings: Record<string, Building>; // key = vertexId
  roads: Record<string, string>; // key = edgeId, value = ownerId
  knights: Record<string, Knight>; // key = knightId
  knightByVertex: Record<string, string>; // key = vertexId, value = knightId
}

export interface DiceRollResult {
  whiteDie: number; // yellow/white die (1..6)
  redDie: number; // red die (1..6)
  total: number;
  eventDie?: EventDieFace;
}

export interface ResourceYieldEvent {
  hexId: string;
  playerId: string;
  card: TradeableCard;
  amount: number;
}

export type PendingAction =
  | {
      type: 'DISCARD_CARDS';
      playerId: string;
      count: number;
      reason: 'SEVEN' | 'SABOTEUR';
    }
  | {
      type: 'MOVE_ROBBER';
      playerId: string;
      source: 'SEVEN' | 'CLASSIC_KNIGHT' | 'CK_KNIGHT' | 'BISHOP';
      knightId?: string;
    }
  | {
      type: 'STEAL_CARD';
      playerId: string;
      hexId: string;
      candidateIds: string[];
    }
  | {
      type: 'AQUEDUCT_CHOICE';
      playerId: string;
    }
  | {
      type: 'BARBARIAN_PILLAGE_CHOICE';
      playerId: string;
    }
  | {
      type: 'BARBARIAN_TIE_REWARD';
      playerId: string;
    }
  | {
      type: 'DISCARD_PROGRESS_CARD';
      playerId: string;
    }
  | {
      type: 'DISPLACE_KNIGHT';
      playerId: string;
      knightId: string;
      displacedFromVertexId: string;
      legalVertexIds: string[];
    }
  | {
      type: 'PLACE_ROAD_FREE';
      playerId: string;
      remaining: number;
    }
  | {
      type: 'DIPLOMAT_RELOCATE_ROAD';
      playerId: string;
    }
  | {
      type: 'WEDDING_GIVE_CARDS';
      playerId: string;
      toPlayerId: string;
      count: number;
    }
  | {
      type: 'DESERTER_REMOVE_KNIGHT';
      playerId: string;
      casterId: string;
    }
  | {
      type: 'DESERTER_PLACE_KNIGHT';
      playerId: string;
      level: 1 | 2 | 3;
      active: boolean;
    }
  | {
      type: 'COMMERCIAL_HARBOR_OFFER';
      playerId: string;
      targetIds: string[];
      currentIndex: number;
    }
  | {
      type: 'COMMERCIAL_HARBOR_RESPONSE';
      playerId: string;
      casterId: string;
      offeredResource: ResourceType;
      remainingTargetIds: string[];
    }
  | {
      type: 'TRADE_OFFER';
      playerId: string; // responder (same as toPlayerId)
      offerId: string;
      fromPlayerId: string;
      toPlayerId: string;
      give: Partial<Record<TradeableCard, number>>;
      want: Partial<Record<TradeableCard, number>>;
    };

export interface DeferredRollResolution {
  dice: DiceRollResult;
  stage: 'AFTER_EVENT_DISCARDS' | 'AFTER_BARBARIAN_ATTACK';
}

export interface LogEntry {
  id: number;
  turn: number;
  playerId?: string;
  key: string;
  params?: Record<string, string | number>;
}

export interface MetropolisHolder {
  ownerId: string;
  vertexId: string | null; // null if player reached level 4 without a free city
  locked: boolean; // true once reached level 5
}

export type GamePhase =
  | 'SETUP_PLACE_SETTLEMENT'
  | 'SETUP_PLACE_ROAD'
  | 'PRE_ROLL'
  | 'MAIN'
  | 'GAME_OVER';

export interface GameState {
  schemaVersion: number;
  gameId: string;
  seed: number;
  rngState: number;
  config: GameConfig;
  phase: GamePhase;
  turnNumber: number;
  activePlayerIndex: number;
  setupStep: number; // 0 .. (2 * numPlayers - 1)
  setupLastVertexId: string | null;
  board: BoardState;
  players: PlayerState[];
  bank: {
    resources: ResourceMap;
    commodities: CommodityMap;
  };
  robberHexId: string;
  merchant: {
    hexId: string | null;
    ownerId: string | null;
  };
  barbarianPosition: number; // 0..7
  barbariansAttackedOnce: boolean;
  metropolises: Record<ImprovementTrack, MetropolisHolder | null>;
  longestRoad: {
    ownerId: string | null;
    length: number;
  };
  largestArmy: {
    ownerId: string | null;
    count: number;
  };
  classicDevDeck: ClassicDevCardType[];
  progressDecks: Record<ImprovementTrack, ProgressCardType[]>;
  lastDice: DiceRollResult | null;
  lastYields: ResourceYieldEvent[];
  diceStats: Record<number, number>; // 2..12
  alchemistChoice: { whiteDie: number; redDie: number } | null;
  craneDiscountActive: boolean;
  medicineDiscountActive: boolean;
  merchantFleetCard: TradeableCard | null;
  pendingActions: PendingAction[];
  deferredRoll: DeferredRollResolution | null;
  log: LogEntry[];
  actionSeq: number;
  nextIdCounter: number;
  winnerId: string | null;
  vpHistory: Array<{ turn: number; vps: Record<string, number> }>;
}

export type GameAction =
  | { type: 'SETUP_PLACE_SETTLEMENT'; playerId: string; vertexId: string }
  | { type: 'SETUP_PLACE_ROAD'; playerId: string; edgeId: string }
  | { type: 'ROLL_DICE'; playerId: string }
  | { type: 'END_TURN'; playerId: string }
  | { type: 'BUILD_ROAD'; playerId: string; edgeId: string }
  | { type: 'BUILD_SETTLEMENT'; playerId: string; vertexId: string }
  | { type: 'BUILD_CITY'; playerId: string; vertexId: string }
  | { type: 'BUILD_CITY_WALL'; playerId: string; vertexId: string }
  | { type: 'BUY_CLASSIC_DEV_CARD'; playerId: string }
  | {
      type: 'PLAY_CLASSIC_DEV_CARD';
      playerId: string;
      cardId: string;
      resource1?: ResourceType;
      resource2?: ResourceType;
    }
  | { type: 'UPGRADE_CITY_TRACK'; playerId: string; track: ImprovementTrack; metropolisVertexId?: string }
  | { type: 'BUILD_KNIGHT'; playerId: string; vertexId: string }
  | { type: 'ACTIVATE_KNIGHT'; playerId: string; knightId: string }
  | { type: 'PROMOTE_KNIGHT'; playerId: string; knightId: string }
  | { type: 'MOVE_KNIGHT'; playerId: string; knightId: string; targetVertexId: string }
  | { type: 'CHASE_ROBBER'; playerId: string; knightId: string }
  | {
      type: 'TRADE_BANK';
      playerId: string;
      give: TradeableCard;
      giveAmount: number;
      receive: TradeableCard;
    }
  | {
      type: 'PROPOSE_TRADE';
      playerId: string;
      toPlayerId: string;
      give: Partial<Record<TradeableCard, number>>;
      want: Partial<Record<TradeableCard, number>>;
    }
  | { type: 'RESPOND_TRADE'; playerId: string; offerId: string; accept: boolean }
  | { type: 'DISCARD_CARDS'; playerId: string; cards: Partial<Record<TradeableCard, number>> }
  | { type: 'MOVE_ROBBER'; playerId: string; hexId: string }
  | { type: 'STEAL_CARD'; playerId: string; targetPlayerId: string }
  | { type: 'AQUEDUCT_TAKE'; playerId: string; resource: ResourceType }
  | { type: 'PILLAGE_CITY'; playerId: string; vertexId: string }
  | { type: 'CHOOSE_BARBARIAN_REWARD_DECK'; playerId: string; deck: ImprovementTrack }
  | { type: 'DISCARD_PROGRESS_CARD'; playerId: string; cardId: string }
  | { type: 'RESOLVE_DISPLACE_KNIGHT'; playerId: string; targetVertexId: string | null }
  | { type: 'PLACE_FREE_ROAD'; playerId: string; edgeId: string }
  | { type: 'SKIP_FREE_ROAD'; playerId: string }
  | { type: 'DIPLOMAT_PLACE_ROAD'; playerId: string; edgeId: string | null }
  | { type: 'WEDDING_GIVE'; playerId: string; cards: Partial<Record<TradeableCard, number>> }
  | { type: 'DESERTER_CHOOSE_KNIGHT'; playerId: string; knightId: string }
  | { type: 'DESERTER_PLACE_KNIGHT'; playerId: string; vertexId: string | null }
  | { type: 'COMMERCIAL_HARBOR_CHOOSE_RESOURCE'; playerId: string; resource: ResourceType | null }
  | { type: 'COMMERCIAL_HARBOR_GIVE_COMMODITY'; playerId: string; commodity: CommodityType }
  | {
      type: 'PLAY_PROGRESS_CARD';
      playerId: string;
      cardId: string;
      // Optional card-specific parameters:
      hexId?: string;
      hexId2?: string;
      resource?: ResourceType;
      commodity?: CommodityType;
      tradeableCard?: TradeableCard;
      targetPlayerId?: string;
      targetCardId?: string;
      stolenCards?: Partial<Record<TradeableCard, number>>;
      edgeId?: string;
      knightId?: string;
      knightIds?: string[];
      whiteDie?: number;
      redDie?: number;
    };
