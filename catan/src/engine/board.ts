import { shuffleArray } from './rng';
import type { BoardState, Edge, HexTile, MapPreset, Port, PortType, TerrainType, Vertex } from './types';

export const HEX_SIZE = 72; // radius from center to corner in SVG coordinates
const SQRT3 = Math.sqrt(3);

// Standard 19-hex axial coordinates (radius 2)
const AXIAL_COORDS: Array<{ q: number; r: number }> = [];
for (let r = -2; r <= 2; r++) {
  const qMin = Math.max(-2, -r - 2);
  const qMax = Math.min(2, -r + 2);
  for (let q = qMin; q <= qMax; q++) {
    AXIAL_COORDS.push({ q, r });
  }
}

// 6 axial neighbor directions (clockwise starting East)
const AXIAL_DIRS: Array<{ q: number; r: number }> = [
  { q: 1, r: 0 },
  { q: 0, r: 1 },
  { q: -1, r: 1 },
  { q: -1, r: 0 },
  { q: 0, r: -1 },
  { q: 1, r: -1 },
];

// Pointy-top hex corners (clockwise starting from top = -90 deg)
// Corner angles: -90, -30, 30, 90, 150, 210
const CORNER_ANGLES_DEG = [-90, -30, 30, 90, 150, 210];

// For corner c (0..5) of hex (q,r), which 2 neighbor directions share this corner?
// Corner 0 (top, -90°): between NW (0,-1) and NE (1,-1)
// Corner 1 (top-right, -30°): between NE (1,-1) and E (1,0)
// Corner 2 (bottom-right, 30°): between E (1,0) and SE (0,1)
// Corner 3 (bottom, 90°): between SE (0,1) and SW (-1,1)
// Corner 4 (bottom-left, 150°): between SW (-1,1) and W (-1,0)
// Corner 5 (top-left, 210°): between W (-1,0) and NW (0,-1)
const CORNER_NEIGHBOR_DIRS: Array<[{ q: number; r: number }, { q: number; r: number }]> = [
  [{ q: 0, r: -1 }, { q: 1, r: -1 }],
  [{ q: 1, r: -1 }, { q: 1, r: 0 }],
  [{ q: 1, r: 0 }, { q: 0, r: 1 }],
  [{ q: 0, r: 1 }, { q: -1, r: 1 }],
  [{ q: -1, r: 1 }, { q: -1, r: 0 }],
  [{ q: -1, r: 0 }, { q: 0, r: -1 }],
];

function canonicalHexKey(q: number, r: number): string {
  return `${q},${r}`;
}

/**
 * Canonical integer-based vertex ID derived strictly from the 3 axial hex coordinates
 * meeting at that corner (including virtual sea hexes), completely immune to floating-point drift!
 */
function canonicalVertexId(q: number, r: number, cornerIdx: number): string {
  const [d1, d2] = CORNER_NEIGHBOR_DIRS[cornerIdx];
  const triple = [
    canonicalHexKey(q, r),
    canonicalHexKey(q + d1.q, r + d1.r),
    canonicalHexKey(q + d2.q, r + d2.r),
  ].sort();
  return `v:${triple.join('|')}`;
}

function canonicalEdgeId(v1: string, v2: string): string {
  return v1 < v2 ? `e:${v1}~${v2}` : `e:${v2}~${v1}`;
}

function axialToPixel(q: number, r: number): { x: number; y: number } {
  const x = HEX_SIZE * (SQRT3 * q + (SQRT3 / 2) * r);
  const y = HEX_SIZE * (1.5 * r);
  return { x, y };
}

const STANDARD_TERRAINS: TerrainType[] = [
  'forest', 'forest', 'forest', 'forest',
  'pasture', 'pasture', 'pasture', 'pasture',
  'fields', 'fields', 'fields', 'fields',
  'hills', 'hills', 'hills',
  'mountains', 'mountains', 'mountains',
  'desert',
];

const STANDARD_NUMBERS: number[] = [
  2, 3, 3, 4, 4, 5, 5, 6, 6, 8, 8, 9, 9, 10, 10, 11, 11, 12,
];

// Beginner / Classic preset in canonical AXIAL_COORDS order
const CLASSIC_BEGINNER_LAYOUT: Array<{ terrain: TerrainType; num: number | null }> = [
  // r = -2 (q = 0, 1, 2)
  { terrain: 'mountains', num: 10 },
  { terrain: 'pasture', num: 2 },
  { terrain: 'forest', num: 9 },
  // r = -1 (q = -1, 0, 1, 2)
  { terrain: 'fields', num: 12 },
  { terrain: 'hills', num: 6 },
  { terrain: 'pasture', num: 4 },
  { terrain: 'hills', num: 10 },
  // r = 0 (q = -2, -1, 0, 1, 2)
  { terrain: 'fields', num: 9 },
  { terrain: 'forest', num: 11 },
  { terrain: 'desert', num: null },
  { terrain: 'forest', num: 3 },
  { terrain: 'mountains', num: 8 },
  // r = 1 (q = -2, -1, 0, 1)
  { terrain: 'forest', num: 8 },
  { terrain: 'mountains', num: 3 },
  { terrain: 'fields', num: 4 },
  { terrain: 'pasture', num: 5 },
  // r = 2 (q = -2, -1, 0)
  { terrain: 'hills', num: 5 },
  { terrain: 'fields', num: 6 },
  { terrain: 'pasture', num: 11 },
];

const STANDARD_PORT_TYPES: PortType[] = [
  'generic',
  'wheat',
  'ore',
  'generic',
  'sheep',
  'generic',
  'generic',
  'brick',
  'wood',
];

function areHexesAdjacent(a: { q: number; r: number }, b: { q: number; r: number }): boolean {
  const dq = a.q - b.q;
  const dr = a.r - b.r;
  return AXIAL_DIRS.some((d) => d.q === dq && d.r === dr);
}

function isBalancedNumbers(
  coords: Array<{ q: number; r: number }>,
  terrains: TerrainType[],
  numbers: Array<number | null>
): boolean {
  // Rule 1: No two 6s or 8s adjacent
  for (let i = 0; i < coords.length; i++) {
    const ni = numbers[i];
    if (ni !== 6 && ni !== 8) continue;
    for (let j = i + 1; j < coords.length; j++) {
      const nj = numbers[j];
      if (nj !== 6 && nj !== 8) continue;
      if (areHexesAdjacent(coords[i], coords[j])) return false;
    }
  }
  // Rule 2: No two 2s/12s adjacent, and no two identical numbers adjacent
  for (let i = 0; i < coords.length; i++) {
    const ni = numbers[i];
    if (ni === null) continue;
    for (let j = i + 1; j < coords.length; j++) {
      const nj = numbers[j];
      if (nj === null) continue;
      if (areHexesAdjacent(coords[i], coords[j])) {
        if (ni === nj) return false;
        if ((ni === 2 || ni === 12) && (nj === 2 || nj === 12)) return false;
      }
    }
  }
  // Rule 3: Same resource shouldn't hold both 6 and 8 if avoidable
  const hotByTerrain: Partial<Record<TerrainType, number>> = {};
  for (let i = 0; i < terrains.length; i++) {
    if (numbers[i] === 6 || numbers[i] === 8) {
      hotByTerrain[terrains[i]] = (hotByTerrain[terrains[i]] ?? 0) + 1;
      if ((hotByTerrain[terrains[i]] ?? 0) > 1) return false;
    }
  }
  return true;
}

export function generateBoard(
  rngState: number,
  preset: MapPreset
): { board: BoardState; robberHexId: string; nextRngState: number } {
  let state = rngState;

  let terrains: TerrainType[];
  let numbers: Array<number | null>;

  if (preset === 'CLASSIC_BEGINNER') {
    terrains = CLASSIC_BEGINNER_LAYOUT.map((c) => c.terrain);
    numbers = CLASSIC_BEGINNER_LAYOUT.map((c) => c.num);
  } else {
    const tShuf = shuffleArray(state, STANDARD_TERRAINS);
    terrains = tShuf.result;
    state = tShuf.nextState;

    // Assign numbers (retry until balanced for BALANCED preset)
    numbers = [];
    const maxAttempts = preset === 'BALANCED' ? 400 : 1;
    let found = false;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      const nShuf = shuffleArray(state, STANDARD_NUMBERS);
      state = nShuf.nextState;
      let idx = 0;
      const candidate = terrains.map((t) => (t === 'desert' ? null : nShuf.result[idx++]));
      if (preset !== 'BALANCED' || isBalancedNumbers(AXIAL_COORDS, terrains, candidate)) {
        numbers = candidate;
        found = true;
        break;
      }
    }
    if (!found) {
      // Fallback: relax only Rule 3, enforce no adjacent 6/8
      for (let attempt = 0; attempt < 400; attempt++) {
        const nShuf = shuffleArray(state, STANDARD_NUMBERS);
        state = nShuf.nextState;
        let idx = 0;
        const candidate = terrains.map((t) => (t === 'desert' ? null : nShuf.result[idx++]));
        let redAdj = false;
        for (let i = 0; i < AXIAL_COORDS.length && !redAdj; i++) {
          if (candidate[i] !== 6 && candidate[i] !== 8) continue;
          for (let j = i + 1; j < AXIAL_COORDS.length; j++) {
            if ((candidate[j] === 6 || candidate[j] === 8) && areHexesAdjacent(AXIAL_COORDS[i], AXIAL_COORDS[j])) {
              redAdj = true;
              break;
            }
          }
        }
        if (!redAdj) {
          numbers = candidate;
          break;
        }
      }
    }
  }

  const hexes: Record<string, HexTile> = {};
  const hexOrder: string[] = [];
  const vertices: Record<string, Vertex> = {};
  const edges: Record<string, Edge> = {};

  let robberHexId = '';

  AXIAL_COORDS.forEach(({ q, r }, i) => {
    const hexId = `h:${q},${r}`;
    const center = axialToPixel(q, r);
    const hexVertexIds: string[] = [];
    const hexEdgeIds: string[] = [];

    for (let c = 0; c < 6; c++) {
      const vid = canonicalVertexId(q, r, c);
      hexVertexIds.push(vid);
      if (!vertices[vid]) {
        const rad = (CORNER_ANGLES_DEG[c] * Math.PI) / 180;
        vertices[vid] = {
          id: vid,
          x: Number((center.x + HEX_SIZE * Math.cos(rad)).toFixed(3)),
          y: Number((center.y + HEX_SIZE * Math.sin(rad)).toFixed(3)),
          hexIds: [],
          adjacentVertexIds: [],
          adjacentEdgeIds: [],
          portId: null,
        };
      }
      if (!vertices[vid].hexIds.includes(hexId)) {
        vertices[vid].hexIds.push(hexId);
      }
    }

    for (let c = 0; c < 6; c++) {
      const v1 = hexVertexIds[c];
      const v2 = hexVertexIds[(c + 1) % 6];
      const eid = canonicalEdgeId(v1, v2);
      hexEdgeIds.push(eid);

      if (!edges[eid]) {
        const p1 = vertices[v1];
        const p2 = vertices[v2];
        edges[eid] = {
          id: eid,
          vertexIds: [v1, v2],
          hexIds: [],
          x1: p1.x,
          y1: p1.y,
          x2: p2.x,
          y2: p2.y,
        };
      }
      if (!edges[eid].hexIds.includes(hexId)) {
        edges[eid].hexIds.push(hexId);
      }
      if (!vertices[v1].adjacentVertexIds.includes(v2)) {
        vertices[v1].adjacentVertexIds.push(v2);
      }
      if (!vertices[v2].adjacentVertexIds.includes(v1)) {
        vertices[v2].adjacentVertexIds.push(v1);
      }
      if (!vertices[v1].adjacentEdgeIds.includes(eid)) {
        vertices[v1].adjacentEdgeIds.push(eid);
      }
      if (!vertices[v2].adjacentEdgeIds.includes(eid)) {
        vertices[v2].adjacentEdgeIds.push(eid);
      }
    }

    const terrain = terrains[i];
    if (terrain === 'desert') {
      robberHexId = hexId;
    }

    hexes[hexId] = {
      id: hexId,
      q,
      r,
      terrain,
      numberToken: numbers[i],
      x: Number(center.x.toFixed(3)),
      y: Number(center.y.toFixed(3)),
      vertexIds: hexVertexIds,
      edgeIds: hexEdgeIds,
    };
    hexOrder.push(hexId);
  });

  // Assert exact topological invariants: 19 hexes, 54 vertices, 72 edges
  const vertexOrder = Object.keys(vertices).sort();
  const edgeOrder = Object.keys(edges).sort();
  if (hexOrder.length !== 19 || vertexOrder.length !== 54 || edgeOrder.length !== 72) {
    throw new Error(
      `Invalid board topology: hexes=${hexOrder.length}, vertices=${vertexOrder.length}, edges=${edgeOrder.length}`
    );
  }

  // Place 9 evenly spaced coastal ports around the 30 perimeter edges
  const coastalEdges = edgeOrder
    .map((eid) => edges[eid])
    .filter((e) => e.hexIds.length === 1);

  // Order coastal edges clockwise by midpoint angle around (0,0)
  coastalEdges.sort((a, b) => {
    const angA = Math.atan2((a.y1 + a.y2) / 2, (a.x1 + a.x2) / 2);
    const angB = Math.atan2((b.y1 + b.y2) / 2, (b.x1 + b.x2) / 2);
    return angA - angB;
  });

  // Select 9 well-spaced non-adjacent coastal edges (indices around 30 coastal edges)
  const portEdgeIndices = [0, 3, 7, 10, 13, 17, 20, 23, 27];
  let portTypes = [...STANDARD_PORT_TYPES];
  if (preset !== 'CLASSIC_BEGINNER') {
    const pShuf = shuffleArray(state, STANDARD_PORT_TYPES);
    portTypes = pShuf.result;
    state = pShuf.nextState;
  }

  const ports: Record<string, Port> = {};
  const portOrder: string[] = [];

  portEdgeIndices.forEach((edgeIdx, idx) => {
    const edge = coastalEdges[edgeIdx];
    const type = portTypes[idx];
    const midX = (edge.x1 + edge.x2) / 2;
    const midY = (edge.y1 + edge.y2) / 2;
    const len = Math.hypot(midX, midY) || 1;
    // Push port badge outward into the sea from the coastal edge midpoint
    const px = Number((midX + (midX / len) * 52).toFixed(3));
    const py = Number((midY + (midY / len) * 52).toFixed(3));
    const angle = Math.atan2(midY, midX);

    const portId = `p:${idx}`;
    ports[portId] = {
      id: portId,
      type,
      ratio: type === 'generic' ? 3 : 2,
      vertexIds: edge.vertexIds,
      edgeId: edge.id,
      x: px,
      y: py,
      angle,
    };
    portOrder.push(portId);
    vertices[edge.vertexIds[0]].portId = portId;
    vertices[edge.vertexIds[1]].portId = portId;
  });

  return {
    board: {
      hexes,
      hexOrder,
      vertices,
      vertexOrder,
      edges,
      edgeOrder,
      ports,
      portOrder,
      buildings: {},
      roads: {},
      knights: {},
      knightByVertex: {},
    },
    robberHexId,
    nextRngState: state,
  };
}
