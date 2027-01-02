import React, { useRef, useState } from 'react';
import { Maximize2, ZoomIn, ZoomOut } from 'lucide-react';
import { HEX_SIZE } from '../../engine/board';
import { COLOR_HEX, NUMBER_PIPS } from '../../engine/constants';
import type { GameState, ImprovementTrack, Knight } from '../../engine/types';
import { buildingAsset, knightAsset, SPECIAL_ASSETS, tileAsset } from '../assets';
import { CARD_EMOJI } from '../i18n/translations';

export interface BoardHighlights {
  vertices?: string[];
  edges?: string[];
  hexes?: string[];
  knights?: string[];
  previewType?: 'settlement' | 'city' | 'city_wall' | 'road' | 'knight' | 'robber' | 'hex';
}

interface HexBoardProps {
  state: GameState;
  highlights: BoardHighlights;
  highlightEnabled: boolean;
  showSideBarbarianTrack: boolean;
  previewTarget: { kind: 'vertex' | 'edge' | 'hex'; id: string } | null;
  onSelectVertex: (vertexId: string) => void;
  onSelectEdge: (edgeId: string) => void;
  onSelectHex: (hexId: string) => void;
  onConfirmVertex?: (vertexId: string) => void;
  onConfirmEdge?: (edgeId: string) => void;
  onConfirmHex?: (hexId: string) => void;
  onSelectKnight: (knight: Knight, screenX: number, screenY: number) => void;
  onOpenBarbarianModal?: () => void;
}

const SQRT3 = Math.sqrt(3);
const HEX_W = HEX_SIZE * SQRT3;
const HEX_H = HEX_SIZE * 2;

const TRACK_BADGE_COLOR: Record<ImprovementTrack, string> = {
  trade: '#f59e0b',
  politics: '#3b82f6',
  science: '#22c55e',
};

// 7 curved stations along the left side of the island matching Catan_Board_Barbarians_Reference.jpg
const BARBARIAN_STATIONS: Array<{ x: number; y: number }> = [
  { x: -395, y: 215 }, // 0 (start/sea)
  { x: -425, y: 150 }, // 1
  { x: -445, y: 80 },  // 2
  { x: -452, y: 8 },   // 3
  { x: -445, y: -64 }, // 4
  { x: -426, y: -132 },// 5
  { x: -398, y: -195 },// 6
  { x: -365, y: -252 },// 7 (coastal fortress!)
];

export const HexBoard: React.FC<HexBoardProps> = ({
  state,
  highlights,
  highlightEnabled,
  showSideBarbarianTrack,
  previewTarget,
  onSelectVertex,
  onSelectEdge,
  onSelectHex,
  onConfirmVertex,
  onConfirmEdge,
  onConfirmHex,
  onSelectKnight,
  onOpenBarbarianModal,
}) => {
  const [zoom, setZoom] = useState(1);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const dragRef = useRef<{
    active: boolean;
    startX: number;
    startY: number;
    origX: number;
    origY: number;
    moved: boolean;
  }>({ active: false, startX: 0, startY: 0, origX: 0, origY: 0, moved: false });
  const pinchRef = useRef<{ dist: number; startZoom: number } | null>(null);

  const playerMap = React.useMemo(
    () => Object.fromEntries(state.players.map((p) => [p.id, p])),
    [state.players]
  );

  const activePlayer = state.players[state.activePlayerIndex];

  const vSet = new Set(highlights.vertices ?? []);
  const eSet = new Set(highlights.edges ?? []);
  const hSet = new Set(highlights.hexes ?? []);
  const kSet = new Set(highlights.knights ?? []);

  // ViewBox adapts cleanly when side barbarian track is shown (desktop / landscape)
  // Extra top padding ensures the floating prompt pill never overlaps the top coastal harbor!
  const isCK = state.config.mode === 'CITIES_AND_KNIGHTS';
  const vbX = isCK && showSideBarbarianTrack ? -520 : -415;
  const vbW = isCK && showSideBarbarianTrack ? 945 : 830;
  const vbY = -410;
  const vbH = 795;

  const handlePointerDown = (e: React.PointerEvent<SVGSVGElement>) => {
    if (e.button !== 0) return;
    dragRef.current = {
      active: true,
      startX: e.clientX,
      startY: e.clientY,
      origX: pan.x,
      origY: pan.y,
      moved: false,
    };
  };

  const handlePointerMove = (e: React.PointerEvent<SVGSVGElement>) => {
    if (!dragRef.current.active) return;
    const dx = e.clientX - dragRef.current.startX;
    const dy = e.clientY - dragRef.current.startY;
    if (Math.hypot(dx, dy) > 8) {
      dragRef.current.moved = true;
    }
    if (dragRef.current.moved) {
      const scaleFactor = (vbW / Math.max(360, window.innerWidth)) / zoom;
      setPan({
        x: Math.max(-320, Math.min(320, dragRef.current.origX + dx * scaleFactor)),
        y: Math.max(-280, Math.min(280, dragRef.current.origY + dy * scaleFactor)),
      });
    }
  };

  const handlePointerUp = () => {
    dragRef.current.active = false;
  };

  const handleWheel = (e: React.WheelEvent<SVGSVGElement>) => {
    e.preventDefault();
    const factor = e.deltaY < 0 ? 1.12 : 0.89;
    setZoom((z) => Math.max(0.75, Math.min(2.4, Number((z * factor).toFixed(3)))));
  };

  const handleTouchStart = (e: React.TouchEvent<SVGSVGElement>) => {
    if (e.touches.length === 2) {
      const dx = e.touches[0].clientX - e.touches[1].clientX;
      const dy = e.touches[0].clientY - e.touches[1].clientY;
      pinchRef.current = { dist: Math.hypot(dx, dy), startZoom: zoom };
      dragRef.current.moved = true;
    }
  };

  const handleTouchMove = (e: React.TouchEvent<SVGSVGElement>) => {
    if (e.touches.length === 2 && pinchRef.current) {
      const dx = e.touches[0].clientX - e.touches[1].clientX;
      const dy = e.touches[0].clientY - e.touches[1].clientY;
      const dist = Math.hypot(dx, dy);
      const ratio = dist / Math.max(1, pinchRef.current.dist);
      setZoom(Math.max(0.75, Math.min(2.4, pinchRef.current.startZoom * ratio)));
    }
  };

  const handleTouchEnd = () => {
    pinchRef.current = null;
  };

  const guardTap = (fn: () => void) => {
    if (dragRef.current.moved) return;
    fn();
  };

  const resetView = () => {
    setZoom(1);
    setPan({ x: 0, y: 0 });
  };

  // Group floating resource yields by hexId for clean badges
  const yieldsByHex = React.useMemo(() => {
    const map: Record<string, Array<{ card: typeof state.lastYields[number]['card']; amount: number }>> = {};
    for (const y of state.lastYields) {
      if (!map[y.hexId]) map[y.hexId] = [];
      const ex = map[y.hexId].find((e) => e.card === y.card);
      if (ex) ex.amount += y.amount;
      else map[y.hexId].push({ card: y.card, amount: y.amount });
    }
    return map;
  }, [state.lastYields]);

  const barbStation = BARBARIAN_STATIONS[Math.min(7, Math.max(0, state.barbarianPosition))];

  return (
    <div className="relative h-full w-full overflow-hidden bg-[#1e6a8c]">
      <svg
        viewBox={`${vbX} ${vbY} ${vbW} ${vbH}`}
        className="h-full w-full touch-none select-none"
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerLeave={handlePointerUp}
        onWheel={handleWheel}
        onTouchStart={handleTouchStart}
        onTouchMove={handleTouchMove}
        onTouchEnd={handleTouchEnd}
      >
        <defs>
          <radialGradient id="oceanGrad" cx="50%" cy="48%" r="65%">
            <stop offset="0%" stopColor="#3ba6c4" />
            <stop offset="55%" stopColor="#267b9c" />
            <stop offset="100%" stopColor="#164b68" />
          </radialGradient>
          <filter id="pieceShadow" x="-25%" y="-25%" width="150%" height="150%">
            <feDropShadow dx="0" dy="3" stdDeviation="2.5" floodColor="#091a26" floodOpacity="0.55" />
          </filter>
          <filter id="goldGlow" x="-30%" y="-30%" width="160%" height="160%">
            <feDropShadow dx="0" dy="0" stdDeviation="4" floodColor="#fbbf24" floodOpacity="0.95" />
          </filter>
        </defs>

        {/* Ocean Background */}
        <rect x={vbX - 300} y={vbY - 300} width={vbW + 600} height={vbH + 600} fill="url(#oceanGrad)" />

        {/* Subtle decorative wave ripples */}
        <g opacity="0.16" stroke="#c8f1ff" strokeWidth="2" fill="none" strokeLinecap="round">
          <path d="M-340,-270 q18,-8 36,0 t36,0" />
          <path d="M260,-240 q18,-8 36,0 t36,0" />
          <path d="M295,180 q20,-8 40,0 t40,0" />
          <path d="M-320,275 q18,-8 36,0 t36,0" />
          <path d="M180,295 q18,-8 36,0 t36,0" />
        </g>

        {/* Zoomable & Pannable World Group */}
        <g transform={`translate(${pan.x}, ${pan.y}) scale(${zoom})`}>
          {/* Curved Barbarian Track on Left Side (C&K Desktop / Landscape) */}
          {isCK && showSideBarbarianTrack && (
            <g
              className="cursor-pointer"
              onClick={() => guardTap(() => onOpenBarbarianModal?.())}
            >
              {/* Sea Track Ribbon */}
              <path
                d="M -395 225 C -465 110, -475 -75, -365 -252"
                fill="none"
                stroke="#163f57"
                strokeWidth="58"
                strokeLinecap="round"
                opacity="0.88"
              />
              <path
                d="M -395 225 C -465 110, -475 -75, -365 -252"
                fill="none"
                stroke="#65b8d4"
                strokeWidth="48"
                strokeLinecap="round"
                opacity="0.45"
              />
              <path
                d="M -395 225 C -465 110, -475 -75, -365 -252"
                fill="none"
                stroke="#d9f3ff"
                strokeWidth="2"
                strokeDasharray="6 6"
                opacity="0.7"
              />

              {/* Station Circles 1..7 */}
              {BARBARIAN_STATIONS.slice(1).map((pt, idx) => {
                const stepNum = idx + 1;
                const reached = state.barbarianPosition >= stepNum;
                return (
                  <g key={stepNum} transform={`translate(${pt.x}, ${pt.y})`}>
                    <circle
                      r={stepNum === 7 ? 20 : 15}
                      fill={stepNum === 7 ? '#b91c1c' : reached ? '#f59e0b' : '#f5ecd7'}
                      stroke="#3b2615"
                      strokeWidth="2.5"
                    />
                    <text
                      textAnchor="middle"
                      dominantBaseline="central"
                      fontSize={stepNum === 7 ? 15 : 13}
                      fontWeight="800"
                      fill={stepNum === 7 ? '#fef2f2' : '#291a0d'}
                    >
                      {stepNum}
                    </text>
                  </g>
                );
              })}

              {/* Barbarian Ship Sprite smoothly positioned */}
              <g
                transform={`translate(${barbStation.x}, ${barbStation.y - 4})`}
                style={{ transition: 'transform 260ms ease-out' }}
                filter="url(#pieceShadow)"
              >
                <image
                  href={SPECIAL_ASSETS.barbarianShip}
                  x={-30}
                  y={-30}
                  width={60}
                  height={60}
                />
              </g>
            </g>
          )}

          {/* Sandy Island Coastline Glow beneath hexes */}
          <g>
            {state.board.hexOrder.map((hid) => {
              const hex = state.board.hexes[hid];
              const pts = hex.vertexIds
                .map((vid) => {
                  const v = state.board.vertices[vid];
                  const dx = v.x - hex.x;
                  const dy = v.y - hex.y;
                  return `${(hex.x + dx * 1.18).toFixed(1)},${(hex.y + dy * 1.18).toFixed(1)}`;
                })
                .join(' ');
              return (
                <polygon
                  key={`sand-${hid}`}
                  points={pts}
                  fill="#edd9a3"
                  stroke="#c7ecfa"
                  strokeWidth="7"
                  strokeLinejoin="round"
                  opacity="0.92"
                />
              );
            })}
          </g>

          {/* Coastal Harbors / Ports (Wooden Piers + Harbor Badges) */}
          <g>
            {state.board.portOrder.map((pid) => {
              const port = state.board.ports[pid];
              const v1 = state.board.vertices[port.vertexIds[0]];
              const v2 = state.board.vertices[port.vertexIds[1]];
              return (
                <g key={pid}>
                  {/* Wooden piers */}
                  <line
                    x1={port.x}
                    y1={port.y}
                    x2={v1.x}
                    y2={v1.y}
                    stroke="#7c4d25"
                    strokeWidth="5"
                    strokeLinecap="round"
                  />
                  <line
                    x1={port.x}
                    y1={port.y}
                    x2={v2.x}
                    y2={v2.y}
                    stroke="#7c4d25"
                    strokeWidth="5"
                    strokeLinecap="round"
                  />
                  <line
                    x1={port.x}
                    y1={port.y}
                    x2={v1.x}
                    y2={v1.y}
                    stroke="#b57c44"
                    strokeWidth="2.2"
                    strokeDasharray="4 4"
                  />
                  <line
                    x1={port.x}
                    y1={port.y}
                    x2={v2.x}
                    y2={v2.y}
                    stroke="#b57c44"
                    strokeWidth="2.2"
                    strokeDasharray="4 4"
                  />
                  {/* Badge */}
                  <g transform={`translate(${port.x}, ${port.y})`} filter="url(#pieceShadow)">
                    <circle r="21" fill="#fdf6e2" stroke="#6b4423" strokeWidth="2.5" />
                    <text
                      y="-4"
                      textAnchor="middle"
                      dominantBaseline="central"
                      fontSize="13"
                      fontWeight="800"
                      fill="#2c1808"
                    >
                      {port.type === 'generic' ? '?' : CARD_EMOJI[port.type]}
                    </text>
                    <text
                      y="11"
                      textAnchor="middle"
                      dominantBaseline="central"
                      fontSize="10"
                      fontWeight="800"
                      fill="#5a3414"
                      direction="ltr"
                    >
                      {port.ratio}:1
                    </text>
                  </g>
                </g>
              );
            })}
          </g>

          {/* 19 Illustrated Terrain Hexes + Number Tokens */}
          <g>
            {state.board.hexOrder.map((hid) => {
              const hex = state.board.hexes[hid];
              const isHighlighted = highlightEnabled && hSet.has(hid);
              const isLastRolled =
                state.lastDice &&
                hex.numberToken !== null &&
                state.lastDice.total === hex.numberToken &&
                hid !== state.robberHexId;
              const isPreview = previewTarget?.kind === 'hex' && previewTarget.id === hid;

              const pts = hex.vertexIds
                .map((vid) => {
                  const v = state.board.vertices[vid];
                  return `${v.x},${v.y}`;
                })
                .join(' ');

              const pips = hex.numberToken ? NUMBER_PIPS[hex.numberToken] ?? 0 : 0;
              const isHot = hex.numberToken === 6 || hex.numberToken === 8;

              return (
                <g
                  key={hid}
                  className={hSet.has(hid) ? 'cursor-pointer' : undefined}
                  onClick={() => {
                    if (hSet.has(hid)) guardTap(() => onSelectHex(hid));
                  }}
                  onDoubleClick={(ev) => {
                    if (hSet.has(hid)) {
                      ev.stopPropagation();
                      guardTap(() => (onConfirmHex ?? onSelectHex)(hid));
                    }
                  }}
                >
                  {/* Illustrated WebP Tile Sprite */}
                  <image
                    href={tileAsset(hex.terrain)}
                    x={hex.x - HEX_W / 2 - 1}
                    y={hex.y - HEX_H / 2 - 1}
                    width={HEX_W + 2}
                    height={HEX_H + 2}
                    preserveAspectRatio="none"
                  />
                  {/* Crisp hex outline */}
                  <polygon
                    points={pts}
                    fill={
                      isPreview
                        ? 'rgba(251, 191, 36, 0.35)'
                        : isHighlighted
                          ? 'rgba(253, 224, 71, 0.22)'
                          : isLastRolled
                            ? 'rgba(254, 240, 138, 0.18)'
                            : 'transparent'
                    }
                    stroke={
                      isPreview
                        ? '#f59e0b'
                        : isHighlighted
                          ? '#fde047'
                          : isLastRolled
                            ? '#fef08a'
                            : '#5d4224'
                    }
                    strokeWidth={isPreview || isHighlighted ? 4 : isLastRolled ? 3.5 : 2}
                  />

                  {/* Number Token */}
                  {hex.numberToken !== null && (
                    <g transform={`translate(${hex.x}, ${hex.y})`} filter="url(#pieceShadow)">
                      <circle
                        r="21"
                        fill={isLastRolled ? '#fef9c3' : '#fbf3dd'}
                        stroke={isHot ? '#b91c1c' : '#6b4a26'}
                        strokeWidth={isHot ? 2.5 : 2}
                      />
                      <text
                        y="-3"
                        textAnchor="middle"
                        dominantBaseline="central"
                        fontSize={isHot ? '20' : '18'}
                        fontWeight="800"
                        fill={isHot ? '#b91c1c' : '#24160b'}
                      >
                        {hex.numberToken}
                      </text>
                      {/* Probability Pips */}
                      <g transform="translate(0, 11)">
                        {Array.from({ length: pips }).map((_, pi) => {
                          const offset = (pi - (pips - 1) / 2) * 5.2;
                          return (
                            <circle
                              key={pi}
                              cx={offset}
                              cy={0}
                              r={1.7}
                              fill={isHot ? '#b91c1c' : '#4a321b'}
                            />
                          );
                        })}
                      </g>
                    </g>
                  )}

                  {/* Robber Figure (offset slightly so number token stays 100% legible!) */}
                  {state.robberHexId === hid && (
                    <g
                      transform={`translate(${hex.x + 24}, ${hex.y - 4})`}
                      filter="url(#pieceShadow)"
                    >
                      <image
                        href={SPECIAL_ASSETS.robber}
                        x={-17}
                        y={-30}
                        width={34}
                        height={52}
                      />
                    </g>
                  )}

                  {/* Merchant Figure (offset on left side with owner color ring!) */}
                  {state.merchant.hexId === hid && state.merchant.ownerId && (
                    <g
                      transform={`translate(${hex.x - 24}, ${hex.y - 4})`}
                      filter="url(#pieceShadow)"
                    >
                      <circle
                        cy="14"
                        r="14"
                        fill={COLOR_HEX[playerMap[state.merchant.ownerId].color].primary}
                        stroke="#ffffff"
                        strokeWidth="2"
                      />
                      <image
                        href={SPECIAL_ASSETS.merchant}
                        x={-16}
                        y={-28}
                        width={32}
                        height={48}
                      />
                    </g>
                  )}
                </g>
              );
            })}
          </g>

          {/* Roads (SVG thick rounded bars with dark outlines + Longest Road gold glow) */}
          <g>
            {Object.entries(state.board.roads).map(([eid, ownerId]) => {
              const e = state.board.edges[eid];
              const col = COLOR_HEX[playerMap[ownerId].color];
              const isLongest = state.longestRoad.ownerId === ownerId;
              return (
                <g key={eid} filter={isLongest ? 'url(#goldGlow)' : undefined}>
                  <line
                    x1={e.x1}
                    y1={e.y1}
                    x2={e.x2}
                    y2={e.y2}
                    stroke="#1c120a"
                    strokeWidth="12"
                    strokeLinecap="round"
                  />
                  <line
                    x1={e.x1}
                    y1={e.y1}
                    x2={e.x2}
                    y2={e.y2}
                    stroke={col.primary}
                    strokeWidth="7.5"
                    strokeLinecap="round"
                  />
                </g>
              );
            })}
          </g>

          {/* Interactive Legal Road Edges (with generous invisible touch hitbox!) */}
          <g>
            {state.board.edgeOrder.map((eid) => {
              if (!eSet.has(eid)) return null;
              const e = state.board.edges[eid];
              const isPreview = previewTarget?.kind === 'edge' && previewTarget.id === eid;
              const col = COLOR_HEX[activePlayer.color].primary;
              return (
                <g
                  key={`hl-e-${eid}`}
                  className="cursor-pointer"
                  onClick={() => guardTap(() => onSelectEdge(eid))}
                  onDoubleClick={(ev) => {
                    ev.stopPropagation();
                    guardTap(() => (onConfirmEdge ?? onSelectEdge)(eid));
                  }}
                >
                  {/* Large invisible touch hitbox */}
                  <line
                    x1={e.x1}
                    y1={e.y1}
                    x2={e.x2}
                    y2={e.y2}
                    stroke="transparent"
                    strokeWidth="26"
                    strokeLinecap="round"
                  />
                  {highlightEnabled && (
                    <line
                      x1={e.x1}
                      y1={e.y1}
                      x2={e.x2}
                      y2={e.y2}
                      stroke={isPreview ? col : '#fde047'}
                      strokeWidth={isPreview ? 9 : 6}
                      strokeLinecap="round"
                      strokeDasharray={isPreview ? undefined : '8 6'}
                      opacity={isPreview ? 0.9 : 0.85}
                    />
                  )}
                </g>
              );
            })}
          </g>

          {/* Buildings (Settlements, Cities, Walled Cities, Metropolises) */}
          <g>
            {Object.entries(state.board.buildings).map(([vid, b]) => {
              const v = state.board.vertices[vid];
              const color = playerMap[b.ownerId].color;
              const spriteType = b.metropolis
                ? 'metropolis'
                : b.type === 'city'
                  ? b.hasWall
                    ? 'city_wall'
                    : 'city'
                  : 'settlement';
              const size = b.metropolis ? 52 : b.type === 'city' ? 46 : 38;
              const metroHolder = b.metropolis ? state.metropolises[b.metropolis] : null;
              const isTargetable = vSet.has(vid);
              const isHighlighted = highlightEnabled && isTargetable;
              const isPreview = previewTarget?.kind === 'vertex' && previewTarget.id === vid;

              return (
                <g
                  key={`b-${vid}`}
                  transform={`translate(${v.x}, ${v.y})`}
                  className={isTargetable ? 'cursor-pointer' : undefined}
                  onClick={() => {
                    if (isTargetable) guardTap(() => onSelectVertex(vid));
                  }}
                  onDoubleClick={(ev) => {
                    if (isTargetable) {
                      ev.stopPropagation();
                      guardTap(() => (onConfirmVertex ?? onSelectVertex)(vid));
                    }
                  }}
                >
                  {(isHighlighted || isPreview) && (
                    <circle
                      r={isPreview ? 27 : 25}
                      fill={isPreview ? 'rgba(251, 191, 36, 0.45)' : 'rgba(253, 224, 71, 0.35)'}
                      stroke={isPreview ? '#f59e0b' : '#fde047'}
                      strokeWidth={isPreview ? 3.5 : 3}
                      className={isPreview ? undefined : 'animate-pulse-ring'}
                    />
                  )}
                  <image
                    href={buildingAsset(spriteType, color)}
                    x={-size / 2}
                    y={-size / 2 - 4}
                    width={size}
                    height={size}
                    filter="url(#pieceShadow)"
                  />
                  {/* Metropolis Track Indicator + Lock Icon */}
                  {b.metropolis && (
                    <g transform="translate(15, -18)">
                      <circle
                        r="9"
                        fill={TRACK_BADGE_COLOR[b.metropolis]}
                        stroke="#ffffff"
                        strokeWidth="1.8"
                      />
                      <text
                        textAnchor="middle"
                        dominantBaseline="central"
                        fontSize="9"
                        fontWeight="800"
                        fill="#ffffff"
                      >
                        {metroHolder?.locked ? '🔒' : '★'}
                      </text>
                    </g>
                  )}
                </g>
              );
            })}
          </g>

          {/* Knights (Level 1/2/3, Active/Inactive sprites + interactive click!) */}
          <g>
            {Object.values(state.board.knights).map((k) => {
              const v = state.board.vertices[k.vertexId];
              const color = playerMap[k.ownerId].color;
              const isTargetableVertex = vSet.has(k.vertexId);
              const isActionable = kSet.has(k.id);

              return (
                <g
                  key={k.id}
                  transform={`translate(${v.x}, ${v.y})`}
                  className="cursor-pointer"
                  onClick={(ev) =>
                    guardTap(() => {
                      if (isTargetableVertex) {
                        onSelectVertex(k.vertexId);
                      } else {
                        onSelectKnight(k, ev.clientX, ev.clientY);
                      }
                    })
                  }
                  onDoubleClick={(ev) => {
                    if (isTargetableVertex) {
                      ev.stopPropagation();
                      guardTap(() => (onConfirmVertex ?? onSelectVertex)(k.vertexId));
                    }
                  }}
                >
                  {(isActionable || isTargetableVertex) && highlightEnabled && (
                    <circle
                      r="22"
                      fill={
                        isTargetableVertex
                          ? 'rgba(244, 63, 94, 0.32)'
                          : 'rgba(56, 189, 248, 0.25)'
                      }
                      stroke={isTargetableVertex ? '#fb7185' : '#38bdf8'}
                      strokeWidth="2.5"
                      className="animate-pulse-ring"
                    />
                  )}
                  <image
                    href={knightAsset(k.level, color, k.active)}
                    x={-21}
                    y={-21}
                    width={42}
                    height={42}
                    filter="url(#pieceShadow)"
                  />
                  {/* Small numeric strength pill */}
                  <circle cx="14" cy="12" r="7.5" fill="#1c1917" stroke="#fde68a" strokeWidth="1.2" />
                  <text
                    x="14"
                    y="12.5"
                    textAnchor="middle"
                    dominantBaseline="central"
                    fontSize="9.5"
                    fontWeight="800"
                    fill="#fef3c7"
                  >
                    {k.level}
                  </text>
                </g>
              );
            })}
          </g>

          {/* Interactive Legal Empty Vertices (Settlement / Knight build / Move targets) */}
          <g>
            {state.board.vertexOrder.map((vid) => {
              if (!vSet.has(vid)) return null;
              if (state.board.buildings[vid] || state.board.knightByVertex[vid]) return null;
              const v = state.board.vertices[vid];
              const isPreview = previewTarget?.kind === 'vertex' && previewTarget.id === vid;
              return (
                <g
                  key={`hl-v-${vid}`}
                  transform={`translate(${v.x}, ${v.y})`}
                  className="cursor-pointer"
                  onClick={() => guardTap(() => onSelectVertex(vid))}
                  onDoubleClick={(ev) => {
                    ev.stopPropagation();
                    guardTap(() => (onConfirmVertex ?? onSelectVertex)(vid));
                  }}
                >
                  {/* Generous 44px touch hitbox */}
                  <circle r="22" fill="transparent" />
                  {isPreview ? (
                    <g opacity="0.85">
                      <circle r="18" fill="rgba(251, 191, 36, 0.45)" stroke="#f59e0b" strokeWidth="3" />
                      {highlights.previewType === 'knight' ? (
                        <image
                          href={knightAsset(1, activePlayer.color, false)}
                          x={-18}
                          y={-18}
                          width={36}
                          height={36}
                        />
                      ) : (
                        <image
                          href={buildingAsset(
                            highlights.previewType === 'city' ? 'city' : 'settlement',
                            activePlayer.color
                          )}
                          x={-18}
                          y={-20}
                          width={36}
                          height={36}
                        />
                      )}
                    </g>
                  ) : (
                    highlightEnabled && (
                      <circle
                        r="11.5"
                        fill="rgba(254, 240, 138, 0.85)"
                        stroke="#78350f"
                        strokeWidth="2.5"
                        className="animate-pulse-ring"
                      />
                    )
                  )}
                </g>
              );
            })}
          </g>

          {/* Floating Resource/Commodity Yield Badges */}
          <g pointerEvents="none">
            {Object.entries(yieldsByHex).map(([hid, items]) => {
              const hex = state.board.hexes[hid];
              return (
                <g key={`yield-${hid}-${state.actionSeq}`} transform={`translate(${hex.x}, ${hex.y - 26})`}>
                  <g className="animate-float-badge">
                    <rect
                      x={-28}
                      y={-13}
                      width={56}
                      height={24}
                      rx={12}
                      fill="rgba(15, 23, 42, 0.88)"
                      stroke="#fbbf24"
                      strokeWidth="1.5"
                    />
                    <text
                      textAnchor="middle"
                      dominantBaseline="central"
                      y={-1}
                      fontSize="12"
                      fontWeight="800"
                      fill="#fef3c7"
                      direction="ltr"
                    >
                      {items.map((it) => `+${it.amount}${CARD_EMOJI[it.card]}`).join(' ')}
                    </text>
                  </g>
                </g>
              );
            })}
          </g>
        </g>
      </svg>

      {/* Zoom / Recenter Floating Controls */}
      <div className="absolute bottom-3 end-3 z-10 flex flex-col gap-1.5">
        <button
          onClick={() => setZoom((z) => Math.min(2.4, Number((z * 1.18).toFixed(2))))}
          aria-label="Zoom in"
          className="flex h-9 w-9 items-center justify-center rounded-xl border border-white/20 bg-slate-950/70 text-white shadow backdrop-blur-md hover:bg-slate-900"
        >
          <ZoomIn className="h-4 w-4" />
        </button>
        <button
          onClick={() => setZoom((z) => Math.max(0.75, Number((z * 0.84).toFixed(2))))}
          aria-label="Zoom out"
          className="flex h-9 w-9 items-center justify-center rounded-xl border border-white/20 bg-slate-950/70 text-white shadow backdrop-blur-md hover:bg-slate-900"
        >
          <ZoomOut className="h-4 w-4" />
        </button>
        <button
          onClick={resetView}
          aria-label="Reset view"
          className="flex h-9 w-9 items-center justify-center rounded-xl border border-white/20 bg-slate-950/70 text-white shadow backdrop-blur-md hover:bg-slate-900"
        >
          <Maximize2 className="h-4 w-4" />
        </button>
      </div>
    </div>
  );
};
