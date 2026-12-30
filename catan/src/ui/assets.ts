import type { PlayerColor, TerrainType } from '../engine/types';

const BASE = import.meta.env.BASE_URL || './';

export function assetUrl(relPath: string): string {
  const cleanBase = BASE.endsWith('/') ? BASE : `${BASE}/`;
  const cleanRel = relPath.startsWith('/') ? relPath.slice(1) : relPath;
  return `${cleanBase}assets/${cleanRel}`;
}

export function tileAsset(terrain: TerrainType): string {
  return assetUrl(`tiles/${terrain}.webp`);
}

export function buildingAsset(
  type: 'settlement' | 'city' | 'city_wall' | 'metropolis',
  color: PlayerColor
): string {
  return assetUrl(`pieces/${type}_${color}.webp`);
}

export function knightAsset(
  level: 1 | 2 | 3,
  color: PlayerColor,
  active: boolean
): string {
  return assetUrl(`pieces/knight_${level}_${color}_${active ? 'active' : 'inactive'}.webp`);
}

export const SPECIAL_ASSETS = {
  heroBg: assetUrl('hero-bg.webp'),
  robber: assetUrl('pieces/robber.webp'),
  merchant: assetUrl('pieces/merchant.webp'),
  barbarianShip: assetUrl('pieces/barbarian_ship.webp'),
};

const ALL_PRELOAD_URLS: string[] = [
  SPECIAL_ASSETS.heroBg,
  SPECIAL_ASSETS.robber,
  SPECIAL_ASSETS.merchant,
  SPECIAL_ASSETS.barbarianShip,
  ...(['forest', 'pasture', 'fields', 'hills', 'mountains', 'desert'] as TerrainType[]).map(tileAsset),
  ...(['red', 'blue', 'orange', 'white'] as PlayerColor[]).flatMap((c) => [
    buildingAsset('settlement', c),
    buildingAsset('city', c),
    buildingAsset('city_wall', c),
    buildingAsset('metropolis', c),
    knightAsset(1, c, true),
    knightAsset(1, c, false),
    knightAsset(2, c, true),
    knightAsset(2, c, false),
    knightAsset(3, c, true),
    knightAsset(3, c, false),
  ]),
];

let preloaded = false;

export function preloadGameAssets(): Promise<void> {
  if (preloaded || typeof Image === 'undefined') return Promise.resolve();
  preloaded = true;
  return Promise.all(
    ALL_PRELOAD_URLS.map(
      (url) =>
        new Promise<void>((resolve) => {
          const img = new Image();
          img.onload = () => resolve();
          img.onerror = () => resolve();
          img.src = url;
        })
    )
  ).then(() => undefined);
}
