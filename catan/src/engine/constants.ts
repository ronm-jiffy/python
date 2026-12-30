import type {
  ClassicDevCardType,
  CommodityMap,
  CommodityType,
  EventDieFace,
  ImprovementTrack,
  PlayerColor,
  ProgressCardType,
  ResourceMap,
  ResourceType,
  TerrainType,
  TradeableCard,
} from './types';

export const SCHEMA_VERSION = 1;

export const RESOURCES: ResourceType[] = ['wood', 'brick', 'sheep', 'wheat', 'ore'];
export const COMMODITIES: CommodityType[] = ['cloth', 'coin', 'paper'];
export const ALL_TRADEABLE_CARDS: TradeableCard[] = [...RESOURCES, ...COMMODITIES];
export const TRACKS: ImprovementTrack[] = ['trade', 'politics', 'science'];
export const PLAYER_COLORS: PlayerColor[] = ['red', 'blue', 'orange', 'white'];

export const EVENT_DIE_FACES: EventDieFace[] = [
  'barbarian',
  'barbarian',
  'barbarian',
  'trade',
  'politics',
  'science',
];

export const BANK_INITIAL_RESOURCES: ResourceMap = {
  wood: 19,
  brick: 19,
  sheep: 19,
  wheat: 19,
  ore: 19,
};

export const BANK_INITIAL_COMMODITIES: CommodityMap = {
  cloth: 12,
  coin: 12,
  paper: 12,
};

export const PIECE_LIMITS = {
  settlements: 5,
  cities: 4,
  roads: 15,
  cityWalls: 3,
  knightsPerLevel: 2,
} as const;

export const TERRAIN_TO_RESOURCE: Record<TerrainType, ResourceType | null> = {
  forest: 'wood',
  pasture: 'sheep',
  fields: 'wheat',
  hills: 'brick',
  mountains: 'ore',
  desert: null,
};

export const TERRAIN_TO_COMMODITY: Record<TerrainType, CommodityType | null> = {
  forest: 'paper',
  pasture: 'cloth',
  mountains: 'coin',
  fields: null,
  hills: null,
  desert: null,
};

export const TRACK_COMMODITY: Record<ImprovementTrack, CommodityType> = {
  trade: 'cloth',
  politics: 'coin',
  science: 'paper',
};

export const NUMBER_PIPS: Record<number, number> = {
  2: 1,
  3: 2,
  4: 3,
  5: 4,
  6: 5,
  8: 5,
  9: 4,
  10: 3,
  11: 2,
  12: 1,
};

export const COSTS = {
  road: { wood: 1, brick: 1 } as Partial<ResourceMap>,
  settlement: { wood: 1, brick: 1, sheep: 1, wheat: 1 } as Partial<ResourceMap>,
  city: { wheat: 2, ore: 3 } as Partial<ResourceMap>,
  cityMedicine: { wheat: 1, ore: 2 } as Partial<ResourceMap>,
  classicDevCard: { sheep: 1, wheat: 1, ore: 1 } as Partial<ResourceMap>,
  cityWall: { brick: 2 } as Partial<ResourceMap>,
  knightBuild: { sheep: 1, ore: 1 } as Partial<ResourceMap>,
  knightActivate: { wheat: 1 } as Partial<ResourceMap>,
  knightPromote: { sheep: 1, ore: 1 } as Partial<ResourceMap>,
};

export const CLASSIC_DEV_DECK_COUNTS: Record<ClassicDevCardType, number> = {
  knight: 14,
  victory_point: 5,
  road_building: 2,
  year_of_plenty: 2,
  monopoly: 2,
};

export interface ProgressCardSpec {
  type: ProgressCardType;
  deck: ImprovementTrack;
  copies: number;
  immediateVp?: boolean;
  preRollOnly?: boolean;
}

export const PROGRESS_CARD_SPECS: Record<ProgressCardType, ProgressCardSpec> = {
  // Trade (18)
  merchant: { type: 'merchant', deck: 'trade', copies: 6 },
  resource_monopoly: { type: 'resource_monopoly', deck: 'trade', copies: 4 },
  commercial_harbor: { type: 'commercial_harbor', deck: 'trade', copies: 2 },
  master_merchant: { type: 'master_merchant', deck: 'trade', copies: 2 },
  merchant_fleet: { type: 'merchant_fleet', deck: 'trade', copies: 2 },
  trade_monopoly: { type: 'trade_monopoly', deck: 'trade', copies: 2 },

  // Politics (18)
  spy: { type: 'spy', deck: 'politics', copies: 3 },
  bishop: { type: 'bishop', deck: 'politics', copies: 2 },
  deserter: { type: 'deserter', deck: 'politics', copies: 2 },
  diplomat: { type: 'diplomat', deck: 'politics', copies: 2 },
  intrigue: { type: 'intrigue', deck: 'politics', copies: 2 },
  saboteur: { type: 'saboteur', deck: 'politics', copies: 2 },
  warlord: { type: 'warlord', deck: 'politics', copies: 2 },
  wedding: { type: 'wedding', deck: 'politics', copies: 2 },
  constitution: { type: 'constitution', deck: 'politics', copies: 1, immediateVp: true },

  // Science (18)
  alchemist: { type: 'alchemist', deck: 'science', copies: 2, preRollOnly: true },
  crane: { type: 'crane', deck: 'science', copies: 2 },
  inventor: { type: 'inventor', deck: 'science', copies: 2 },
  irrigation: { type: 'irrigation', deck: 'science', copies: 2 },
  medicine: { type: 'medicine', deck: 'science', copies: 2 },
  mining: { type: 'mining', deck: 'science', copies: 2 },
  road_building_ck: { type: 'road_building_ck', deck: 'science', copies: 2 },
  smith: { type: 'smith', deck: 'science', copies: 2 },
  engineer: { type: 'engineer', deck: 'science', copies: 1 },
  printer: { type: 'printer', deck: 'science', copies: 1, immediateVp: true },
};

export const TRACK_LEVEL_NAMES: Record<ImprovementTrack, string[]> = {
  trade: ['None', 'Market', 'Trading House', 'Merchant Guild', 'Bank', 'Great Exchange'],
  politics: ['None', 'Town Hall', 'Church', 'Fortress', 'Cathedral', 'High Assembly'],
  science: ['None', 'Abbey', 'Library', 'Aqueduct', 'Theater', 'University'],
};

export const COLOR_HEX: Record<PlayerColor, { primary: string; dark: string; light: string; text: string }> = {
  red: { primary: '#cf342b', dark: '#7c1813', light: '#fca5a5', text: '#ffffff' },
  blue: { primary: '#2563eb', dark: '#17377d', light: '#93c5fd', text: '#ffffff' },
  orange: { primary: '#ea7c1e', dark: '#8d4309', light: '#fdba74', text: '#ffffff' },
  white: { primary: '#f5f0e4', dark: '#78716c', light: '#ffffff', text: '#1c1917' },
};

export function emptyResourceMap(): ResourceMap {
  return { wood: 0, brick: 0, sheep: 0, wheat: 0, ore: 0 };
}

export function emptyCommodityMap(): CommodityMap {
  return { cloth: 0, coin: 0, paper: 0 };
}

export function isResource(card: TradeableCard): card is ResourceType {
  return card === 'wood' || card === 'brick' || card === 'sheep' || card === 'wheat' || card === 'ore';
}

export function isCommodity(card: TradeableCard): card is CommodityType {
  return card === 'cloth' || card === 'coin' || card === 'paper';
}
