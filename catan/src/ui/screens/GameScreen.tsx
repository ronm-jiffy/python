import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowLeftRight,
  BookOpen,
  Check,
  Dices,
  Hammer,
  History,
  Menu,
  Shield,
  Sparkles,
  Swords,
  Undo2,
  X,
} from 'lucide-react';
import {
  ALL_TRADEABLE_CARDS,
  COLOR_HEX,
  COMMODITIES,
  COSTS,
  PIECE_LIMITS,
  RESOURCES,
  TRACKS,
} from '../../engine/constants';
import {
  getBarbarianStrength,
  getTotalActiveKnightStrength,
} from '../../engine/barbarians';
import {
  calculatePlayerVP,
  canAfford,
  countPlayerPieces,
  getActivePlayer,
  getLegalRobberHexes,
  getNonMetropolisCityVertices,
  getPlayer,
  getPlayerCardCount,
  getTotalHandCards,
} from '../../engine/helpers';
import {
  canKnightChaseRobber,
  canKnightPerformAction,
  getLegalKnightBuildVertices,
  getReachableKnightVertices,
  hasKnightSupply,
} from '../../engine/knights';
import {
  getLegalBuildCityVertices,
  getLegalBuildCityWallVertices,
  getLegalBuildRoadEdges,
  getLegalBuildSettlementVertices,
  getLegalSetupRoadEdges,
  getLegalSetupSettlementVertices,
} from '../../engine/legalActions';
import {
  canPlayProgressCard,
  getLegalEngineerCities,
  getLegalInventorHexes,
  getLegalMerchantHexes,
  getLegalOpenRoadsForDiplomat,
  getPromotableKnightsForSmith,
} from '../../engine/progressCards';
import type {
  BotSpeed,
  CommodityType,
  GameAction,
  GameState,
  ImprovementTrack,
  Knight,
  ProgressCardInstance,
  ResourceType,
  TradeableCard,
} from '../../engine/types';
import { BotWorkerController } from '../../ai/botController';
import { playSfx } from '../audio/sfx';
import { CARD_COLORS, CARD_EMOJI, TRANSLATIONS, type Lang } from '../i18n/translations';
import { CityFlipChartModal } from '../components/CityFlipChartModal';
import { HexBoard, type BoardHighlights } from '../components/HexBoard';
import { PlayerCardHand } from '../components/PlayerCardHand';
import { TradeModal } from '../components/TradeModal';

interface GameScreenProps {
  state: GameState;
  lang: Lang;
  botSpeed: BotSpeed;
  highlightLegal: boolean;
  canUndo: boolean;
  onDispatch: (action: GameAction, clearUndo?: boolean) => void;
  onUndo: () => void;
  onOpenRules: () => void;
  onOpenSettings: () => void;
  onExitToMenu: () => void;
}

type BuildTool =
  | null
  | 'road'
  | 'settlement'
  | 'city'
  | 'city_wall'
  | 'knight'
  | 'move_knight'
  | 'merchant_hex'
  | 'diplomat_road'
  | 'inventor_hex1'
  | 'inventor_hex2'
  | 'engineer_city';

export const GameScreen: React.FC<GameScreenProps> = ({
  state,
  lang,
  botSpeed,
  highlightLegal,
  canUndo,
  onDispatch,
  onUndo,
  onOpenRules,
  onOpenSettings,
  onExitToMenu,
}) => {
  const t = TRANSLATIONS[lang];
  const isCK = state.config.mode === 'CITIES_AND_KNIGHTS';

  const [buildTool, setBuildTool] = useState<BuildTool>(null);
  const [selectedKnightForMove, setSelectedKnightForMove] = useState<string | null>(null);
  const [activeProgressCardId, setActiveProgressCardId] = useState<string | null>(null);
  const [inventorFirstHex, setInventorFirstHex] = useState<string | null>(null);
  const [previewTarget, setPreviewTarget] = useState<{
    kind: 'vertex' | 'edge' | 'hex';
    id: string;
  } | null>(null);
  const lastCommitRef = useRef<{ actionSeq: number; kind: string; id: string } | null>(null);

  const [showBuildDrawer, setShowBuildDrawer] = useState(false);
  const [showCardsDrawer, setShowCardsDrawer] = useState(false);
  const [showFlipChart, setShowFlipChart] = useState(false);
  const [showTradeModal, setShowTradeModal] = useState(false);
  const [showLogDrawer, setShowLogDrawer] = useState(false);
  const [showPauseMenu, setShowPauseMenu] = useState(false);
  const [showBarbarianModal, setShowBarbarianModal] = useState(false);

  const [knightPopover, setKnightPopover] = useState<{
    knight: Knight;
    x: number;
    y: number;
  } | null>(null);

  // Card parameter picker modal (for Monopoly, Year of Plenty, Alchemist, Merchant Fleet, etc.)
  const [cardParamModal, setCardParamModal] = useState<
    | null
    | { kind: 'classic_monopoly'; cardId: string }
    | { kind: 'classic_yop'; cardId: string; r1: ResourceType; r2: ResourceType }
    | { kind: 'ck_res_monopoly'; cardId: string }
    | { kind: 'ck_trade_monopoly'; cardId: string }
    | { kind: 'ck_merchant_fleet'; cardId: string }
    | { kind: 'ck_alchemist'; cardId: string; w: number; r: number }
  >(null);

  // Discard / Wedding bag state
  const [discardBag, setDiscardBag] = useState<Partial<Record<TradeableCard, number>>>({});

  // Responsive check for showing side barbarian track vs compact top pill
  const [isWide, setIsWide] = useState(() =>
    typeof window !== 'undefined' ? window.innerWidth >= 760 : true
  );
  useEffect(() => {
    const onResize = () => setIsWide(window.innerWidth >= 760);
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  // Toast feed for bot moves
  const [toastMsg, setToastMsg] = useState<string | null>(null);
  const lastLogIdRef = useRef<number>(state.log[state.log.length - 1]?.id ?? 0);
  useEffect(() => {
    const latest = state.log[state.log.length - 1];
    if (latest && latest.id !== lastLogIdRef.current) {
      lastLogIdRef.current = latest.id;
      const actor = latest.playerId
        ? state.players.find((p) => p.id === latest.playerId)?.name
        : null;
      const msg = t.logs[latest.key] ?? latest.key;
      setToastMsg(actor ? `${actor}: ${msg}` : msg);
      const timer = setTimeout(() => setToastMsg(null), 2200);
      return () => clearTimeout(timer);
    }
  }, [state.log, state.players, t.logs]);

  // Determine who needs to act right now
  const pendingHead = state.pendingActions[0] ?? null;
  const activePlayer = getActivePlayer(state);
  const currentActorId = pendingHead ? pendingHead.playerId : activePlayer.id;
  const currentActor = getPlayer(state, currentActorId);

  // Perspective player for HUD: if human is acting show them, else show first human seat
  const primaryHuman = state.players.find((p) => !p.isBot) ?? state.players[0];
  const hudPlayer = !currentActor.isBot ? currentActor : primaryHuman;
  const isHumanTurnToAct = !currentActor.isBot && state.phase !== 'GAME_OVER';

  // Bot Worker Controller
  const botControllerRef = useRef<BotWorkerController | null>(null);
  useEffect(() => {
    botControllerRef.current = new BotWorkerController();
    return () => {
      botControllerRef.current?.terminate();
      botControllerRef.current = null;
    };
  }, []);

  useEffect(() => {
    if (state.phase === 'GAME_OVER') return;
    if (!currentActor.isBot) return;

    const delayMs = botSpeed === 'fast' ? 90 : botSpeed === 'slow' ? 700 : 320;
    let cancelled = false;

    const timer = setTimeout(() => {
      if (cancelled) return;
      const ctrl = botControllerRef.current;
      if (!ctrl) return;
      ctrl
        .computeMove(state, currentActor.id, currentActor.difficulty ?? 'medium')
        .then(({ gameId, actionSeq, action }) => {
          if (cancelled) return;
          if (gameId !== state.gameId || actionSeq !== state.actionSeq) return;
          onDispatch(action, true);
        })
        .catch(() => {
          // ignored safely
        });
    }, delayMs);

    return () => {
      cancelled = true;
    };
  }, [state, currentActor.id, currentActor.isBot, currentActor.difficulty, botSpeed, onDispatch]);

  // Clear local selection whenever actionSeq changes
  useEffect(() => {
    setPreviewTarget(null);
    setDiscardBag({});
    setKnightPopover(null);
    if (state.phase !== 'MAIN') {
      setBuildTool(null);
      setSelectedKnightForMove(null);
    }
  }, [state.actionSeq, state.phase]);

  // Keyboard shortcuts (Space/Enter roll/end, Esc cancel, R rules)
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) return;
      if (e.key === 'Escape') {
        setBuildTool(null);
        setPreviewTarget(null);
        setKnightPopover(null);
        setShowFlipChart(false);
        setShowTradeModal(false);
        setShowLogDrawer(false);
        setShowPauseMenu(false);
        setShowBarbarianModal(false);
        setCardParamModal(null);
      } else if (e.key === 'r' || e.key === 'R') {
        onOpenRules();
      } else if (e.key === ' ' && isHumanTurnToAct && !pendingHead) {
        if (state.phase === 'PRE_ROLL') {
          e.preventDefault();
          dispatchWithSfx({ type: 'ROLL_DICE', playerId: activePlayer.id }, true);
        }
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [isHumanTurnToAct, pendingHead, state.phase, activePlayer.id, onOpenRules]);

  const dispatchWithSfx = (action: GameAction, revealsInfo = false) => {
    if (action.type === 'ROLL_DICE') playSfx('dice');
    else if (
      action.type === 'BUILD_ROAD' ||
      action.type === 'BUILD_SETTLEMENT' ||
      action.type === 'BUILD_CITY' ||
      action.type === 'BUILD_CITY_WALL' ||
      action.type === 'BUILD_KNIGHT' ||
      action.type === 'UPGRADE_CITY_TRACK' ||
      action.type === 'SETUP_PLACE_SETTLEMENT' ||
      action.type === 'SETUP_PLACE_ROAD'
    ) {
      playSfx('build');
    }
    onDispatch(action, revealsInfo);
  };

  // Compute Board Highlights based on phase, pendingHead, or active buildTool
  const highlights: BoardHighlights = useMemo(() => {
    if (!isHumanTurnToAct) return {};

    if (pendingHead) {
      switch (pendingHead.type) {
        case 'MOVE_ROBBER':
          return { hexes: getLegalRobberHexes(state, hudPlayer.id), previewType: 'robber' };
        case 'BARBARIAN_PILLAGE_CHOICE':
          return { vertices: getNonMetropolisCityVertices(state.board, hudPlayer.id) };
        case 'DISPLACE_KNIGHT':
          return { vertices: pendingHead.legalVertexIds, previewType: 'knight' };
        case 'PLACE_ROAD_FREE':
          return { edges: getLegalBuildRoadEdges(state, hudPlayer.id), previewType: 'road' };
        case 'DIPLOMAT_RELOCATE_ROAD':
          return { edges: getLegalBuildRoadEdges(state, hudPlayer.id), previewType: 'road' };
        case 'DESERTER_REMOVE_KNIGHT':
          return {
            knights: Object.values(state.board.knights)
              .filter((k) => k.ownerId === hudPlayer.id)
              .map((k) => k.id),
          };
        case 'DESERTER_PLACE_KNIGHT':
          return {
            vertices: getLegalKnightBuildVertices(state.board, hudPlayer.id),
            previewType: 'knight',
          };
        default:
          return {};
      }
    }

    if (state.phase === 'SETUP_PLACE_SETTLEMENT') {
      const isCity = isCK && state.setupStep >= state.players.length;
      return {
        vertices: getLegalSetupSettlementVertices(state, hudPlayer.id),
        previewType: isCity ? 'city' : 'settlement',
      };
    }
    if (state.phase === 'SETUP_PLACE_ROAD') {
      return { edges: getLegalSetupRoadEdges(state, hudPlayer.id), previewType: 'road' };
    }

    if (state.phase === 'MAIN') {
      switch (buildTool) {
        case 'road':
          return { edges: getLegalBuildRoadEdges(state, hudPlayer.id), previewType: 'road' };
        case 'settlement':
          return {
            vertices: getLegalBuildSettlementVertices(state, hudPlayer.id),
            previewType: 'settlement',
          };
        case 'city':
          return { vertices: getLegalBuildCityVertices(state, hudPlayer.id), previewType: 'city' };
        case 'city_wall':
          return {
            vertices: getLegalBuildCityWallVertices(state, hudPlayer.id),
            previewType: 'city_wall',
          };
        case 'knight':
          return {
            vertices: getLegalKnightBuildVertices(state.board, hudPlayer.id),
            previewType: 'knight',
          };
        case 'move_knight': {
          const k = selectedKnightForMove ? state.board.knights[selectedKnightForMove] : null;
          if (!k) return {};
          return {
            vertices: getReachableKnightVertices(state.board, hudPlayer.id, k.vertexId, k.level),
            previewType: 'knight',
          };
        }
        case 'merchant_hex':
          return { hexes: getLegalMerchantHexes(state, hudPlayer.id), previewType: 'hex' };
        case 'diplomat_road':
          return { edges: getLegalOpenRoadsForDiplomat(state), previewType: 'road' };
        case 'inventor_hex1':
          return { hexes: getLegalInventorHexes(state), previewType: 'hex' };
        case 'inventor_hex2':
          return {
            hexes: getLegalInventorHexes(state).filter((h) => h !== inventorFirstHex),
            previewType: 'hex',
          };
        case 'engineer_city':
          return { vertices: getLegalEngineerCities(state, hudPlayer.id), previewType: 'city_wall' };
        default: {
          // Highlight actionable player knights subtly
          const actionableKnights = isCK
            ? Object.values(state.board.knights)
                .filter((k) => k.ownerId === hudPlayer.id)
                .map((k) => k.id)
            : [];
          return { knights: actionableKnights };
        }
      }
    }

    return {};
  }, [
    isHumanTurnToAct,
    pendingHead,
    state,
    hudPlayer.id,
    isCK,
    buildTool,
    selectedKnightForMove,
    inventorFirstHex,
  ]);

  // Execute confirmed board tap
  const commitBoardSelection = (kind: 'vertex' | 'edge' | 'hex', id: string) => {
    if (
      lastCommitRef.current &&
      lastCommitRef.current.actionSeq === state.actionSeq &&
      lastCommitRef.current.kind === kind &&
      lastCommitRef.current.id === id
    ) {
      return;
    }
    lastCommitRef.current = { actionSeq: state.actionSeq, kind, id };
    setPreviewTarget(null);

    if (pendingHead) {
      if (pendingHead.type === 'MOVE_ROBBER' && kind === 'hex') {
        dispatchWithSfx({ type: 'MOVE_ROBBER', playerId: hudPlayer.id, hexId: id }, true);
        return;
      }
      if (pendingHead.type === 'BARBARIAN_PILLAGE_CHOICE' && kind === 'vertex') {
        dispatchWithSfx({ type: 'PILLAGE_CITY', playerId: hudPlayer.id, vertexId: id }, true);
        return;
      }
      if (pendingHead.type === 'DISPLACE_KNIGHT' && kind === 'vertex') {
        dispatchWithSfx(
          { type: 'RESOLVE_DISPLACE_KNIGHT', playerId: hudPlayer.id, targetVertexId: id },
          true
        );
        return;
      }
      if (pendingHead.type === 'PLACE_ROAD_FREE' && kind === 'edge') {
        dispatchWithSfx({ type: 'PLACE_FREE_ROAD', playerId: hudPlayer.id, edgeId: id });
        return;
      }
      if (pendingHead.type === 'DIPLOMAT_RELOCATE_ROAD' && kind === 'edge') {
        dispatchWithSfx({ type: 'DIPLOMAT_PLACE_ROAD', playerId: hudPlayer.id, edgeId: id });
        return;
      }
      if (pendingHead.type === 'DESERTER_PLACE_KNIGHT' && kind === 'vertex') {
        dispatchWithSfx({ type: 'DESERTER_PLACE_KNIGHT', playerId: hudPlayer.id, vertexId: id });
        return;
      }
      return;
    }

    if (state.phase === 'SETUP_PLACE_SETTLEMENT' && kind === 'vertex') {
      dispatchWithSfx({ type: 'SETUP_PLACE_SETTLEMENT', playerId: hudPlayer.id, vertexId: id }, true);
      return;
    }
    if (state.phase === 'SETUP_PLACE_ROAD' && kind === 'edge') {
      dispatchWithSfx({ type: 'SETUP_PLACE_ROAD', playerId: hudPlayer.id, edgeId: id }, true);
      return;
    }

    if (state.phase === 'MAIN') {
      if (buildTool === 'road' && kind === 'edge') {
        dispatchWithSfx({ type: 'BUILD_ROAD', playerId: hudPlayer.id, edgeId: id });
        setBuildTool(null);
      } else if (buildTool === 'settlement' && kind === 'vertex') {
        dispatchWithSfx({ type: 'BUILD_SETTLEMENT', playerId: hudPlayer.id, vertexId: id });
        setBuildTool(null);
      } else if (buildTool === 'city' && kind === 'vertex') {
        dispatchWithSfx({ type: 'BUILD_CITY', playerId: hudPlayer.id, vertexId: id });
        setBuildTool(null);
      } else if (buildTool === 'city_wall' && kind === 'vertex') {
        dispatchWithSfx({ type: 'BUILD_CITY_WALL', playerId: hudPlayer.id, vertexId: id });
        setBuildTool(null);
      } else if (buildTool === 'knight' && kind === 'vertex') {
        dispatchWithSfx({ type: 'BUILD_KNIGHT', playerId: hudPlayer.id, vertexId: id });
        setBuildTool(null);
      } else if (buildTool === 'move_knight' && selectedKnightForMove && kind === 'vertex') {
        dispatchWithSfx({
          type: 'MOVE_KNIGHT',
          playerId: hudPlayer.id,
          knightId: selectedKnightForMove,
          targetVertexId: id,
        });
        setBuildTool(null);
        setSelectedKnightForMove(null);
      } else if (buildTool === 'merchant_hex' && activeProgressCardId && kind === 'hex') {
        dispatchWithSfx({
          type: 'PLAY_PROGRESS_CARD',
          playerId: hudPlayer.id,
          cardId: activeProgressCardId,
          hexId: id,
        });
        setBuildTool(null);
        setActiveProgressCardId(null);
      } else if (buildTool === 'diplomat_road' && activeProgressCardId && kind === 'edge') {
        dispatchWithSfx({
          type: 'PLAY_PROGRESS_CARD',
          playerId: hudPlayer.id,
          cardId: activeProgressCardId,
          edgeId: id,
        });
        setBuildTool(null);
        setActiveProgressCardId(null);
      } else if (buildTool === 'inventor_hex1' && kind === 'hex') {
        setInventorFirstHex(id);
        setBuildTool('inventor_hex2');
      } else if (buildTool === 'inventor_hex2' && activeProgressCardId && inventorFirstHex && kind === 'hex') {
        dispatchWithSfx({
          type: 'PLAY_PROGRESS_CARD',
          playerId: hudPlayer.id,
          cardId: activeProgressCardId,
          hexId: inventorFirstHex,
          hexId2: id,
        });
        setBuildTool(null);
        setActiveProgressCardId(null);
        setInventorFirstHex(null);
      } else if (buildTool === 'engineer_city' && activeProgressCardId && kind === 'vertex') {
        dispatchWithSfx({
          type: 'PLAY_PROGRESS_CARD',
          playerId: hudPlayer.id,
          cardId: activeProgressCardId,
          hexId: id,
        });
        setBuildTool(null);
        setActiveProgressCardId(null);
      }
    }
  };

  // Tap-to-Preview: first tap previews, second tap (or ✓ button) commits!
  const handleBoardTap = (kind: 'vertex' | 'edge' | 'hex', id: string) => {
    if (previewTarget && previewTarget.kind === kind && previewTarget.id === id) {
      commitBoardSelection(kind, id);
    } else {
      setPreviewTarget({ kind, id });
    }
  };

  const handleKnightClick = (knight: Knight, x: number, y: number) => {
    if (!isHumanTurnToAct) return;
    if (pendingHead?.type === 'DESERTER_REMOVE_KNIGHT' && knight.ownerId === hudPlayer.id) {
      dispatchWithSfx({
        type: 'DESERTER_CHOOSE_KNIGHT',
        playerId: hudPlayer.id,
        knightId: knight.id,
      });
      return;
    }
    if (state.phase === 'MAIN' && !pendingHead && knight.ownerId === hudPlayer.id) {
      setKnightPopover({ knight, x, y });
    }
  };

  const startPlayProgressCard = (card: ProgressCardInstance) => {
    setShowCardsDrawer(false);
    switch (card.type) {
      case 'merchant':
        setActiveProgressCardId(card.id);
        setBuildTool('merchant_hex');
        break;
      case 'diplomat':
        setActiveProgressCardId(card.id);
        setBuildTool('diplomat_road');
        break;
      case 'inventor':
        setActiveProgressCardId(card.id);
        setBuildTool('inventor_hex1');
        break;
      case 'engineer':
        setActiveProgressCardId(card.id);
        setBuildTool('engineer_city');
        break;
      case 'resource_monopoly':
        setCardParamModal({ kind: 'ck_res_monopoly', cardId: card.id });
        break;
      case 'trade_monopoly':
        setCardParamModal({ kind: 'ck_trade_monopoly', cardId: card.id });
        break;
      case 'merchant_fleet':
        setCardParamModal({ kind: 'ck_merchant_fleet', cardId: card.id });
        break;
      case 'alchemist':
        setCardParamModal({ kind: 'ck_alchemist', cardId: card.id, w: 4, r: 4 });
        break;
      case 'smith': {
        const ks = getPromotableKnightsForSmith(state, hudPlayer.id).slice(0, 2);
        dispatchWithSfx({
          type: 'PLAY_PROGRESS_CARD',
          playerId: hudPlayer.id,
          cardId: card.id,
          knightIds: ks,
        });
        break;
      }
      default:
        dispatchWithSfx(
          { type: 'PLAY_PROGRESS_CARD', playerId: hudPlayer.id, cardId: card.id },
          true
        );
        break;
    }
  };

  // Prompts banner text
  const promptBanner = useMemo(() => {
    if (!isHumanTurnToAct) {
      return `${currentActor.name}...`;
    }
    if (pendingHead) {
      switch (pendingHead.type) {
        case 'MOVE_ROBBER':
          return t.moveRobberPrompt;
        case 'BARBARIAN_PILLAGE_CHOICE':
          return t.pillagePrompt;
        case 'DISPLACE_KNIGHT':
          return t.displaceKnightPrompt;
        case 'PLACE_ROAD_FREE':
          return `${t.placeFreeRoadPrompt} (${pendingHead.remaining})`;
        case 'DIPLOMAT_RELOCATE_ROAD':
          return t.diplomatRoadPrompt;
        case 'DESERTER_REMOVE_KNIGHT':
          return t.deserterRemovePrompt;
        case 'DESERTER_PLACE_KNIGHT':
          return t.deserterPlacePrompt;
        default:
          return null;
      }
    }
    if (state.phase === 'SETUP_PLACE_SETTLEMENT') {
      return isCK && state.setupStep >= state.players.length
        ? t.setupCityPrompt
        : t.setupSettlementPrompt;
    }
    if (state.phase === 'SETUP_PLACE_ROAD') return t.setupRoadPrompt;
    if (buildTool === 'road') return `${t.build}: ${t.road}`;
    if (buildTool === 'settlement') return `${t.build}: ${t.settlement}`;
    if (buildTool === 'city') return `${t.build}: ${t.city}`;
    if (buildTool === 'city_wall') return `${t.build}: ${t.cityWall}`;
    if (buildTool === 'knight') return `${t.build}: ${t.basicKnight}`;
    if (buildTool === 'move_knight') return t.moveKnight;
    if (buildTool === 'merchant_hex') return t.progressCards.merchant.desc;
    if (buildTool === 'diplomat_road') return t.progressCards.diplomat.desc;
    if (buildTool === 'inventor_hex1' || buildTool === 'inventor_hex2') return t.progressCards.inventor.desc;
    if (buildTool === 'engineer_city') return t.progressCards.engineer.desc;
    return null;
  }, [isHumanTurnToAct, currentActor.name, pendingHead, state.phase, state.setupStep, state.players.length, isCK, buildTool, t]);

  const barbStrength = isCK ? getBarbarianStrength(state) : 0;
  const activeKnightStr = isCK ? getTotalActiveKnightStrength(state) : 0;
  const isDefended = activeKnightStr >= barbStrength;

  const pieceCounts = countPlayerPieces(state.board, hudPlayer.id);
  const canMainAct = isHumanTurnToAct && state.phase === 'MAIN' && !pendingHead;

  const canBuildRoad =
    canMainAct &&
    canAfford(hudPlayer, COSTS.road) &&
    getLegalBuildRoadEdges(state, hudPlayer.id).length > 0;
  const canBuildSettlement =
    canMainAct &&
    canAfford(hudPlayer, COSTS.settlement) &&
    getLegalBuildSettlementVertices(state, hudPlayer.id).length > 0;
  const cityCost = state.medicineDiscountActive ? COSTS.cityMedicine : COSTS.city;
  const canBuildCity =
    canMainAct &&
    canAfford(hudPlayer, cityCost) &&
    getLegalBuildCityVertices(state, hudPlayer.id).length > 0;
  const canBuildWall =
    canMainAct &&
    isCK &&
    canAfford(hudPlayer, COSTS.cityWall) &&
    getLegalBuildCityWallVertices(state, hudPlayer.id).length > 0;
  const canBuildKnight =
    canMainAct &&
    isCK &&
    hasKnightSupply(state.board, hudPlayer.id, 1) &&
    canAfford(hudPlayer, COSTS.knightBuild) &&
    getLegalKnightBuildVertices(state.board, hudPlayer.id).length > 0;
  const canBuyClassicDev =
    canMainAct &&
    !isCK &&
    state.classicDevDeck.length > 0 &&
    canAfford(hudPlayer, COSTS.classicDevCard);

  const discardTargetCount =
    pendingHead?.type === 'DISCARD_CARDS' || pendingHead?.type === 'WEDDING_GIVE_CARDS'
      ? pendingHead.count
      : 0;
  const discardSelectedCount = Object.values(discardBag).reduce((a, b) => a + (b ?? 0), 0);

  return (
    <div className="relative flex h-full w-full flex-col overflow-hidden bg-[#143a52] text-stone-100">
      {/* TOP BAR (Compact mobile-friendly HUD) */}
      <header className="safe-top z-20 flex flex-col gap-1 border-b border-white/15 bg-slate-950/75 px-2 py-1.5 backdrop-blur-md md:flex-row md:items-center md:justify-between md:px-3">
        {/* Top Row on Mobile / Left+Right on Desktop: Barbarians + Dice + Utilities */}
        <div className="flex items-center justify-between gap-1.5 md:contents">
          {/* Left: Barbarians pill (C&K) + Last Dice */}
          <div className="flex items-center gap-1.5 md:order-1">
            {isCK && (
              <button
                onClick={() => setShowBarbarianModal(true)}
                className={`flex items-center gap-1 rounded-xl border px-2 py-1 text-xs font-extrabold transition ${
                  isDefended
                    ? 'border-emerald-400/45 bg-emerald-500/20 text-emerald-100'
                    : 'border-rose-400/60 bg-rose-500/25 text-rose-100'
                }`}
              >
                <span>⛵</span>
                <span className="font-mono" dir="ltr">
                  {state.barbarianPosition}/7
                </span>
                <span className="opacity-60">|</span>
                <span className="font-mono" dir="ltr">
                  ⚔️{activeKnightStr}/{barbStrength}🏰
                </span>
              </button>
            )}

            {state.lastDice && (
              <div
                key={state.actionSeq}
                className="animate-dice-pop flex items-center gap-1 rounded-xl border border-amber-300/35 bg-slate-900/90 px-2 py-1 text-xs font-extrabold"
                dir="ltr"
              >
                <span className="flex h-5 w-5 items-center justify-center rounded bg-amber-100 text-slate-950">
                  {state.lastDice.whiteDie}
                </span>
                <span className="flex h-5 w-5 items-center justify-center rounded bg-rose-600 text-white">
                  {state.lastDice.redDie}
                </span>
                {state.lastDice.eventDie && (
                  <span
                    className={`flex h-5 w-5 items-center justify-center rounded text-[11px] ${
                      state.lastDice.eventDie === 'barbarian'
                        ? 'bg-slate-700'
                        : state.lastDice.eventDie === 'trade'
                          ? 'bg-amber-500'
                          : state.lastDice.eventDie === 'politics'
                            ? 'bg-sky-500'
                            : 'bg-emerald-500'
                    }`}
                  >
                    {state.lastDice.eventDie === 'barbarian'
                      ? '⛵'
                      : state.lastDice.eventDie === 'trade'
                        ? '🟡'
                        : state.lastDice.eventDie === 'politics'
                          ? '🔵'
                          : '🟢'}
                  </span>
                )}
                <span className="ms-0.5 font-mono text-amber-200">= {state.lastDice.total}</span>
              </div>
            )}
          </div>

          {/* Right: Quick Utilities */}
          <div className="flex items-center gap-1 md:order-3">
            <button
              onClick={() => setShowLogDrawer((v) => !v)}
              title={t.log}
              className="flex h-8 w-8 items-center justify-center rounded-lg bg-white/10 hover:bg-white/20"
            >
              <History className="h-4 w-4" />
            </button>
            <button
              onClick={onOpenRules}
              title={t.rules}
              className="flex h-8 w-8 items-center justify-center rounded-lg bg-white/10 hover:bg-white/20"
            >
              <BookOpen className="h-4 w-4" />
            </button>
            <button
              onClick={() => setShowPauseMenu(true)}
              title={t.pause}
              className="flex h-8 w-8 items-center justify-center rounded-lg bg-white/10 hover:bg-white/20"
            >
              <Menu className="h-4 w-4" />
            </button>
          </div>
        </div>

        {/* Center: Player Strip (fits all 3-4 players cleanly with zero scrollbar on mobile & desktop!) */}
        <div
          className="grid gap-1 md:order-2 md:flex md:flex-1 md:items-center md:justify-center md:gap-1.5"
          style={{ gridTemplateColumns: `repeat(${state.players.length}, minmax(0, 1fr))` }}
        >
          {state.players.map((p, idx) => {
            const isActive = idx === state.activePlayerIndex;
            const vp = calculatePlayerVP(state, p.id, p.id === hudPlayer.id);
            const hand = getTotalHandCards(p);
            const hasLongest = state.longestRoad.ownerId === p.id;
            const hasArmy = state.largestArmy.ownerId === p.id;
            const hasMerch = state.merchant.ownerId === p.id;
            return (
              <div
                key={p.id}
                className={`flex min-w-0 items-center justify-between gap-1 rounded-lg border px-1.5 py-1 text-[10px] transition sm:px-2 sm:text-[11px] ${
                  isActive
                    ? 'border-amber-400 bg-amber-500/20 shadow-sm shadow-amber-500/30'
                    : 'border-white/10 bg-white/5 opacity-80'
                }`}
              >
                <div className="flex min-w-0 items-center gap-1">
                  <span
                    className="h-2.5 w-2.5 shrink-0 rounded-full border border-white/50"
                    style={{ backgroundColor: COLOR_HEX[p.color].primary }}
                  />
                  <span className="truncate font-bold">{p.name}</span>
                </div>
                <div className="flex shrink-0 items-center gap-1 font-mono" dir="ltr">
                  <span className="font-extrabold text-amber-300">{vp}★</span>
                  <span className="text-slate-300">🃏{hand}</span>
                  {hasLongest && <span title={t.longestRoad}>🛣️</span>}
                  {hasArmy && <span title={t.largestArmy}>⚔️</span>}
                  {hasMerch && <span title={t.merchant}>🟣</span>}
                </div>
              </div>
            );
          })}
        </div>
      </header>

      {/* MAIN BOARD AREA */}
      <div className="relative flex-1 overflow-hidden">
        <HexBoard
          state={state}
          highlights={highlights}
          highlightEnabled={highlightLegal}
          showSideBarbarianTrack={isWide}
          previewTarget={previewTarget}
          onSelectVertex={(vid) => handleBoardTap('vertex', vid)}
          onSelectEdge={(eid) => handleBoardTap('edge', eid)}
          onSelectHex={(hid) => handleBoardTap('hex', hid)}
          onConfirmVertex={(vid) => commitBoardSelection('vertex', vid)}
          onConfirmEdge={(eid) => commitBoardSelection('edge', eid)}
          onConfirmHex={(hid) => commitBoardSelection('hex', hid)}
          onSelectKnight={handleKnightClick}
          onOpenBarbarianModal={() => setShowBarbarianModal(true)}
        />

        {/* Floating Prompt / Tap-to-Preview Confirm Pill */}
        {(promptBanner || previewTarget) && (
          <div className="pointer-events-none absolute inset-x-0 top-2 z-20 flex flex-col items-center gap-1.5 px-3">
            {promptBanner && (
              <div className="pointer-events-auto flex items-center gap-2 rounded-full border border-amber-300/50 bg-slate-950/85 px-3.5 py-1.5 text-xs font-bold text-amber-100 shadow-lg backdrop-blur-md">
                <span>{promptBanner}</span>
                {buildTool && (
                  <button
                    onClick={() => {
                      setBuildTool(null);
                      setPreviewTarget(null);
                    }}
                    className="rounded-full bg-white/15 p-0.5 hover:bg-white/25"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                )}
              </div>
            )}

            {previewTarget && (
              <div className="pointer-events-auto flex items-center gap-2 rounded-full border border-emerald-400/60 bg-slate-950/90 px-3 py-1.5 shadow-xl">
                <button
                  onClick={() => commitBoardSelection(previewTarget.kind, previewTarget.id)}
                  className="flex items-center gap-1 rounded-full bg-emerald-500 px-3 py-1 text-xs font-extrabold text-slate-950 hover:bg-emerald-400"
                >
                  <Check className="h-3.5 w-3.5" />
                  {t.confirm}
                </button>
                <button
                  onClick={() => setPreviewTarget(null)}
                  className="flex items-center gap-1 rounded-full bg-white/15 px-2.5 py-1 text-xs font-bold text-white hover:bg-white/25"
                >
                  <X className="h-3.5 w-3.5" />
                  {t.cancel}
                </button>
              </div>
            )}
          </div>
        )}

        {/* Real-time Action Toast */}
        {toastMsg && !promptBanner && (
          <div className="pointer-events-none absolute inset-x-0 top-2 z-10 flex justify-center px-4">
            <div className="rounded-full border border-white/15 bg-slate-950/80 px-3.5 py-1 text-xs font-semibold text-slate-100 shadow backdrop-blur-md">
              {toastMsg}
            </div>
          </div>
        )}

        {/* Contextual Knight Popover */}
        {knightPopover && (
          <div className="fixed inset-0 z-30" onClick={() => setKnightPopover(null)}>
            <div
              onClick={(e) => e.stopPropagation()}
              style={{
                left: Math.min(window.innerWidth - 210, Math.max(12, knightPopover.x - 90)),
                top: Math.min(window.innerHeight - 230, Math.max(64, knightPopover.y - 40)),
              }}
              className="fixed w-52 rounded-2xl border border-amber-300/40 bg-slate-950/95 p-2.5 text-xs shadow-2xl backdrop-blur-md"
            >
              <div className="mb-2 flex items-center justify-between border-b border-white/10 pb-1.5 font-bold text-amber-200">
                <span>
                  ⚔️ {t.knights} Lv.{knightPopover.knight.level} (
                  {knightPopover.knight.active ? 'ON' : 'OFF'})
                </span>
                <button onClick={() => setKnightPopover(null)}>
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>

              <div className="flex flex-col gap-1.5">
                {/* Activate */}
                {!knightPopover.knight.active && (
                  <button
                    disabled={!canAfford(hudPlayer, COSTS.knightActivate)}
                    onClick={() => {
                      dispatchWithSfx({
                        type: 'ACTIVATE_KNIGHT',
                        playerId: hudPlayer.id,
                        knightId: knightPopover.knight.id,
                      });
                      setKnightPopover(null);
                    }}
                    className="rounded-lg bg-amber-500/20 px-2.5 py-1.5 text-start font-bold text-amber-100 hover:bg-amber-500/35 disabled:opacity-40"
                  >
                    ⚡ {t.activateKnight} (1 {CARD_EMOJI.wheat})
                  </button>
                )}

                {/* Promote */}
                {knightPopover.knight.level < 3 && (() => {
                  const k = knightPopover.knight;
                  const nextLvl = (k.level + 1) as 2 | 3;
                  const needsFort = nextLvl === 3 && hudPlayer.cityImprovements.politics < 3;
                  const disabled =
                    k.promotedThisTurn ||
                    needsFort ||
                    !hasKnightSupply(state.board, hudPlayer.id, nextLvl) ||
                    !canAfford(hudPlayer, COSTS.knightPromote);
                  return (
                    <button
                      disabled={disabled}
                      onClick={() => {
                        dispatchWithSfx({
                          type: 'PROMOTE_KNIGHT',
                          playerId: hudPlayer.id,
                          knightId: k.id,
                        });
                        setKnightPopover(null);
                      }}
                      className="rounded-lg bg-sky-500/20 px-2.5 py-1.5 text-start font-bold text-sky-100 hover:bg-sky-500/35 disabled:opacity-40"
                    >
                      <div>
                        ⬆️ {t.promoteKnight} ({CARD_EMOJI.sheep}+{CARD_EMOJI.ore})
                      </div>
                      {needsFort && <div className="text-[10px] text-rose-300">{t.needFortress}</div>}
                      {k.promotedThisTurn && (
                        <div className="text-[10px] text-rose-300">{t.alreadyPromoted}</div>
                      )}
                    </button>
                  );
                })()}

                {/* Move / Displace */}
                {(() => {
                  const k = knightPopover.knight;
                  const canAct = canKnightPerformAction(k);
                  const targets = canAct
                    ? getReachableKnightVertices(state.board, hudPlayer.id, k.vertexId, k.level)
                    : [];
                  return (
                    <button
                      disabled={!canAct || targets.length === 0}
                      onClick={() => {
                        setSelectedKnightForMove(k.id);
                        setBuildTool('move_knight');
                        setKnightPopover(null);
                      }}
                      className="rounded-lg bg-emerald-500/20 px-2.5 py-1.5 text-start font-bold text-emerald-100 hover:bg-emerald-500/35 disabled:opacity-40"
                    >
                      <div>🏃 {t.moveKnight}</div>
                      {k.activatedThisTurn && (
                        <div className="text-[10px] text-rose-300">{t.cannotActSameTurn}</div>
                      )}
                    </button>
                  );
                })()}

                {/* Chase Robber */}
                {canKnightChaseRobber(state, knightPopover.knight) && (
                  <button
                    onClick={() => {
                      dispatchWithSfx(
                        {
                          type: 'CHASE_ROBBER',
                          playerId: hudPlayer.id,
                          knightId: knightPopover.knight.id,
                        },
                        true
                      );
                      setKnightPopover(null);
                    }}
                    className="rounded-lg bg-rose-500/25 px-2.5 py-1.5 text-start font-bold text-rose-100 hover:bg-rose-500/40"
                  >
                    🛡️ {t.chaseRobber}
                  </button>
                )}
              </div>
            </div>
          </div>
        )}

        {/* Log Side Drawer */}
        {showLogDrawer && (
          <div className="absolute inset-y-2 end-2 z-30 flex w-64 flex-col overflow-hidden rounded-2xl border border-white/15 bg-slate-950/90 shadow-2xl backdrop-blur-md">
            <div className="flex items-center justify-between border-b border-white/10 px-3 py-2 text-xs font-bold text-amber-200">
              <span>{t.log}</span>
              <button onClick={() => setShowLogDrawer(false)}>
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="flex-1 overflow-y-auto p-2 text-[11px]">
              {[...state.log].reverse().map((entry) => {
                const actor = entry.playerId
                  ? state.players.find((p) => p.id === entry.playerId)
                  : null;
                return (
                  <div key={entry.id} className="border-b border-white/5 py-1.5">
                    <span className="me-1 font-mono text-[10px] text-slate-400" dir="ltr">
                      T{entry.turn}
                    </span>
                    {actor && (
                      <strong
                        className="me-1"
                        style={{ color: COLOR_HEX[actor.color].light }}
                      >
                        {actor.name}
                      </strong>
                    )}
                    <span className="text-slate-200">{t.logs[entry.key] ?? entry.key}</span>
                  </div>
                );
              })}
            </div>
          </div>
        )}
      </div>

      {/* BOTTOM HUD / SHEET */}
      <footer className="safe-bottom z-20 border-t border-white/15 bg-slate-950/88 px-2.5 pb-2 pt-1.5 backdrop-blur-md">
        <div className="mx-auto flex max-w-4xl flex-col gap-1.5">
          {/* Expandable Build Drawer */}
          {showBuildDrawer && canMainAct && (
            <div className="grid grid-cols-3 gap-1.5 rounded-xl border border-white/10 bg-slate-900/95 p-2 text-xs sm:grid-cols-6">
              <button
                disabled={!canBuildRoad}
                onClick={() => {
                  setBuildTool('road');
                  setShowBuildDrawer(false);
                }}
                className="flex flex-col items-center rounded-lg border border-white/10 bg-white/5 p-1.5 hover:bg-amber-500/20 disabled:opacity-35"
              >
                <span className="font-bold">{t.road}</span>
                <span className="text-[10px] text-slate-300" dir="ltr">
                  {CARD_EMOJI.wood}{CARD_EMOJI.brick} ({PIECE_LIMITS.roads - pieceCounts.roads})
                </span>
              </button>
              <button
                disabled={!canBuildSettlement}
                onClick={() => {
                  setBuildTool('settlement');
                  setShowBuildDrawer(false);
                }}
                className="flex flex-col items-center rounded-lg border border-white/10 bg-white/5 p-1.5 hover:bg-amber-500/20 disabled:opacity-35"
              >
                <span className="font-bold">{t.settlement}</span>
                <span className="text-[10px] text-slate-300" dir="ltr">
                  {CARD_EMOJI.wood}{CARD_EMOJI.brick}{CARD_EMOJI.sheep}{CARD_EMOJI.wheat} ({Math.max(0, PIECE_LIMITS.settlements - pieceCounts.settlements)})
                </span>
              </button>
              <button
                disabled={!canBuildCity}
                onClick={() => {
                  setBuildTool('city');
                  setShowBuildDrawer(false);
                }}
                className="flex flex-col items-center rounded-lg border border-white/10 bg-white/5 p-1.5 hover:bg-amber-500/20 disabled:opacity-35"
              >
                <span className="font-bold">{t.city}</span>
                <span className="text-[10px] text-slate-300" dir="ltr">
                  {state.medicineDiscountActive ? '1' : '2'}{CARD_EMOJI.wheat} {state.medicineDiscountActive ? '2' : '3'}{CARD_EMOJI.ore} ({PIECE_LIMITS.cities - pieceCounts.cities})
                </span>
              </button>
              {isCK ? (
                <>
                  <button
                    disabled={!canBuildWall}
                    onClick={() => {
                      setBuildTool('city_wall');
                      setShowBuildDrawer(false);
                    }}
                    className="flex flex-col items-center rounded-lg border border-white/10 bg-white/5 p-1.5 hover:bg-amber-500/20 disabled:opacity-35"
                  >
                    <span className="font-bold">{t.cityWall}</span>
                    <span className="text-[10px] text-slate-300" dir="ltr">
                      2{CARD_EMOJI.brick} ({PIECE_LIMITS.cityWalls - pieceCounts.walls})
                    </span>
                  </button>
                  <button
                    disabled={!canBuildKnight}
                    onClick={() => {
                      setBuildTool('knight');
                      setShowBuildDrawer(false);
                    }}
                    className="flex flex-col items-center rounded-lg border border-white/10 bg-white/5 p-1.5 hover:bg-amber-500/20 disabled:opacity-35"
                  >
                    <span className="font-bold">{t.basicKnight}</span>
                    <span className="text-[10px] text-slate-300" dir="ltr">
                      {CARD_EMOJI.sheep}{CARD_EMOJI.ore} ({PIECE_LIMITS.knightsPerLevel - pieceCounts.knightsByLevel[1]})
                    </span>
                  </button>
                </>
              ) : (
                <button
                  disabled={!canBuyClassicDev}
                  onClick={() => {
                    dispatchWithSfx({ type: 'BUY_CLASSIC_DEV_CARD', playerId: hudPlayer.id }, true);
                    setShowBuildDrawer(false);
                  }}
                  className="flex flex-col items-center rounded-lg border border-white/10 bg-white/5 p-1.5 hover:bg-amber-500/20 disabled:opacity-35"
                >
                  <span className="font-bold">{t.devCard}</span>
                  <span className="text-[10px] text-slate-300" dir="ltr">
                    {CARD_EMOJI.sheep}{CARD_EMOJI.wheat}{CARD_EMOJI.ore} ({state.classicDevDeck.length})
                  </span>
                </button>
              )}
            </div>
          )}

          {/* Expandable Cards Drawer (Classic Dev Cards or C&K Progress Cards) */}
          {showCardsDrawer && (
            <div className="flex max-h-52 gap-2.5 overflow-x-auto rounded-xl border border-amber-300/20 bg-slate-900/95 p-2.5 text-xs">
              {isCK ? (
                hudPlayer.progressCards.length === 0 ? (
                  <span className="p-2 text-slate-400">—</span>
                ) : (
                  hudPlayer.progressCards.map((c) => {
                    const playable = isHumanTurnToAct && canPlayProgressCard(state, hudPlayer.id, c);
                    const info = t.progressCards[c.type];
                    const deckStyle =
                      c.deck === 'trade'
                        ? {
                            header: 'bg-amber-500 text-slate-950',
                            border: 'border-amber-300/80',
                            icon: '🟡',
                          }
                        : c.deck === 'politics'
                          ? {
                              header: 'bg-sky-500 text-slate-950',
                              border: 'border-sky-300/80',
                              icon: '🔵',
                            }
                          : {
                              header: 'bg-emerald-500 text-slate-950',
                              border: 'border-emerald-300/80',
                              icon: '🟢',
                            };
                    return (
                      <div
                        key={c.id}
                        className={`flex w-40 shrink-0 flex-col justify-between overflow-hidden rounded-xl border-2 bg-[#f8efd8] text-slate-900 shadow-lg ${deckStyle.border}`}
                      >
                        <div>
                          <div
                            className={`flex items-center justify-between px-2 py-1 text-[10px] font-black uppercase tracking-wide ${deckStyle.header}`}
                          >
                            <span>{t.tracks[c.deck]}</span>
                            <span>{deckStyle.icon}</span>
                          </div>
                          <div className="p-2">
                            <div className="text-xs font-extrabold text-amber-950">{info.name}</div>
                            <p className="mt-1 text-[10px] leading-snug text-stone-700">
                              {info.desc}
                            </p>
                          </div>
                        </div>
                        <div className="p-2 pt-0">
                          <button
                            disabled={!playable}
                            onClick={() => startPlayProgressCard(c)}
                            className="w-full rounded-lg bg-amber-600 py-1.5 text-[11px] font-extrabold text-white shadow hover:bg-amber-500 disabled:bg-stone-400 disabled:opacity-50"
                          >
                            {t.playCard}
                          </button>
                        </div>
                      </div>
                    );
                  })
                )
              ) : hudPlayer.classicDevCards.length === 0 ? (
                <span className="p-2 text-slate-400">—</span>
              ) : (
                hudPlayer.classicDevCards.map((c) => {
                  const info = t.classicCards[c.type];
                  const playable =
                    isHumanTurnToAct &&
                    !pendingHead &&
                    (state.phase === 'PRE_ROLL' || state.phase === 'MAIN') &&
                    c.type !== 'victory_point' &&
                    !hudPlayer.playedClassicDevThisTurn &&
                    c.boughtTurn < state.turnNumber &&
                    (state.phase === 'MAIN' || c.type === 'knight');
                  const headerBg =
                    c.type === 'knight'
                      ? 'bg-rose-700 text-rose-50'
                      : c.type === 'victory_point'
                        ? 'bg-amber-500 text-slate-950'
                        : 'bg-indigo-700 text-indigo-50';
                  return (
                    <div
                      key={c.id}
                      className="flex w-40 shrink-0 flex-col justify-between overflow-hidden rounded-xl border-2 border-[#f3e2bc] bg-[#f8efd8] text-slate-900 shadow-lg"
                    >
                      <div>
                        <div
                          className={`flex items-center justify-between px-2 py-1 text-[10px] font-black ${headerBg}`}
                        >
                          <span>{t.devCard}</span>
                          <span>
                            {c.type === 'knight' ? '⚔️' : c.type === 'victory_point' ? '★' : '✨'}
                          </span>
                        </div>
                        <div className="p-2">
                          <div className="text-xs font-extrabold text-amber-950">{info.name}</div>
                          <p className="mt-1 text-[10px] leading-snug text-stone-700">
                            {info.desc}
                          </p>
                        </div>
                      </div>
                      {c.type !== 'victory_point' && (
                        <div className="p-2 pt-0">
                          <button
                            disabled={!playable}
                            onClick={() => {
                              setShowCardsDrawer(false);
                              if (c.type === 'monopoly') {
                                setCardParamModal({ kind: 'classic_monopoly', cardId: c.id });
                              } else if (c.type === 'year_of_plenty') {
                                setCardParamModal({
                                  kind: 'classic_yop',
                                  cardId: c.id,
                                  r1: 'wheat',
                                  r2: 'ore',
                                });
                              } else {
                                dispatchWithSfx(
                                  {
                                    type: 'PLAY_CLASSIC_DEV_CARD',
                                    playerId: hudPlayer.id,
                                    cardId: c.id,
                                  },
                                  true
                                );
                              }
                            }}
                            className="w-full rounded-lg bg-amber-600 py-1.5 text-[11px] font-extrabold text-white shadow hover:bg-amber-500 disabled:bg-stone-400 disabled:opacity-50"
                          >
                            {t.playCard}
                          </button>
                        </div>
                      )}
                    </div>
                  );
                })
              )}
            </div>
          )}

          {/* Row 1: Illustrated Catan Resource (5) + Commodity (3) Cards */}
          <PlayerCardHand
            resources={hudPlayer.resources}
            commodities={hudPlayer.commodities}
            isCK={isCK}
            cardNames={t.cardNames}
          />

          {/* Row 2: Quick Action Buttons */}
          <div className="flex items-center justify-between gap-1.5">
            <div className="flex flex-wrap items-center gap-1.5">
              <button
                disabled={!canMainAct}
                onClick={() => {
                  setShowBuildDrawer((v) => !v);
                  setShowCardsDrawer(false);
                }}
                className={`flex items-center gap-1 rounded-xl px-3 py-2 text-xs font-bold transition ${
                  showBuildDrawer
                    ? 'bg-amber-500 text-slate-950'
                    : 'bg-white/10 text-white hover:bg-white/20 disabled:opacity-35'
                }`}
              >
                <Hammer className="h-4 w-4" />
                {t.build}
              </button>

              {isCK && (
                <button
                  onClick={() => setShowFlipChart(true)}
                  className="flex items-center gap-1 rounded-xl bg-white/10 px-3 py-2 text-xs font-bold text-white transition hover:bg-white/20"
                >
                  <Sparkles className="h-4 w-4 text-amber-300" />
                  {t.upgrades}
                </button>
              )}

              <button
                disabled={!canMainAct}
                onClick={() => setShowTradeModal(true)}
                className="flex items-center gap-1 rounded-xl bg-white/10 px-3 py-2 text-xs font-bold text-white transition hover:bg-white/20 disabled:opacity-35"
              >
                <ArrowLeftRight className="h-4 w-4 text-sky-300" />
                {t.trade}
              </button>

              <button
                onClick={() => {
                  setShowCardsDrawer((v) => !v);
                  setShowBuildDrawer(false);
                }}
                className={`flex items-center gap-1 rounded-xl px-3 py-2 text-xs font-bold transition ${
                  showCardsDrawer
                    ? 'bg-amber-500 text-slate-950'
                    : 'bg-white/10 text-white hover:bg-white/20'
                }`}
              >
                <Swords className="h-4 w-4 text-emerald-300" />
                {t.cards} (
                {isCK ? hudPlayer.progressCards.length : hudPlayer.classicDevCards.length})
              </button>

              {canUndo && canMainAct && (
                <button
                  onClick={onUndo}
                  title={t.undo}
                  className="flex items-center gap-1 rounded-xl bg-white/10 px-2.5 py-2 text-xs font-bold text-amber-200 hover:bg-white/20"
                >
                  <Undo2 className="h-4 w-4" />
                </button>
              )}
            </div>

            {/* Primary CTA: Roll Dice or End Turn */}
            {isHumanTurnToAct && !pendingHead && state.phase === 'PRE_ROLL' && (
              <button
                onClick={() => dispatchWithSfx({ type: 'ROLL_DICE', playerId: hudPlayer.id }, true)}
                className="flex items-center gap-1.5 rounded-xl bg-gradient-to-b from-amber-400 to-amber-600 px-4 py-2 text-xs font-extrabold text-slate-950 shadow-md shadow-amber-900/40 hover:from-amber-300 hover:to-amber-500 active:scale-95 sm:text-sm"
              >
                <Dices className="h-4 w-4" />
                {t.rollDice}
              </button>
            )}

            {isHumanTurnToAct && !pendingHead && state.phase === 'MAIN' && (
              <button
                onClick={() => dispatchWithSfx({ type: 'END_TURN', playerId: hudPlayer.id }, true)}
                className="flex items-center gap-1.5 rounded-xl bg-gradient-to-b from-emerald-400 to-emerald-600 px-4 py-2 text-xs font-extrabold text-slate-950 shadow-md shadow-emerald-950/40 hover:from-emerald-300 hover:to-emerald-500 active:scale-95 sm:text-sm"
              >
                <Check className="h-4 w-4" />
                {t.endTurn}
              </button>
            )}
          </div>
        </div>
      </footer>

      {/* PENDING ACTION MODALS (Human Decisions) */}
      {isHumanTurnToAct && pendingHead && (
        <>
          {/* DISCARD_CARDS / WEDDING_GIVE_CARDS */}
          {(pendingHead.type === 'DISCARD_CARDS' || pendingHead.type === 'WEDDING_GIVE_CARDS') && (
            <div className="fixed inset-0 z-40 flex items-center justify-center bg-slate-950/75 p-4 backdrop-blur-sm">
              <div className="w-full max-w-md rounded-2xl border border-amber-300/35 bg-[#102b3e] p-4 shadow-2xl">
                <h3 className="font-display text-base font-bold text-amber-200">
                  {pendingHead.type === 'DISCARD_CARDS'
                    ? t.selectCardsToDiscard
                    : t.weddingGivePrompt}{' '}
                  ({discardSelectedCount}/{discardTargetCount})
                </h3>
                <div className="mt-3 grid grid-cols-4 gap-2">
                  {(isCK ? ALL_TRADEABLE_CARDS : RESOURCES).map((c) => {
                    const owned = getPlayerCardCount(hudPlayer, c);
                    const picked = discardBag[c] ?? 0;
                    if (owned === 0) return null;
                    return (
                      <div
                        key={c}
                        className="flex flex-col items-center rounded-xl border border-white/10 bg-white/5 p-2 text-xs"
                      >
                        <span className="text-lg">{CARD_EMOJI[c]}</span>
                        <span className="text-[11px]">{t.cardNames[c]}</span>
                        <div className="mt-1 flex items-center gap-1.5" dir="ltr">
                          <button
                            onClick={() =>
                              setDiscardBag((prev) => ({
                                ...prev,
                                [c]: Math.max(0, (prev[c] ?? 0) - 1),
                              }))
                            }
                            className="h-6 w-6 rounded bg-white/15 font-bold"
                          >
                            -
                          </button>
                          <span className="font-mono font-bold text-amber-300">
                            {picked}/{owned}
                          </span>
                          <button
                            disabled={picked >= owned || discardSelectedCount >= discardTargetCount}
                            onClick={() =>
                              setDiscardBag((prev) => ({
                                ...prev,
                                [c]: Math.min(owned, (prev[c] ?? 0) + 1),
                              }))
                            }
                            className="h-6 w-6 rounded bg-white/15 font-bold disabled:opacity-35"
                          >
                            +
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
                <button
                  disabled={discardSelectedCount !== discardTargetCount}
                  onClick={() => {
                    if (pendingHead.type === 'DISCARD_CARDS') {
                      dispatchWithSfx(
                        { type: 'DISCARD_CARDS', playerId: hudPlayer.id, cards: discardBag },
                        true
                      );
                    } else {
                      dispatchWithSfx(
                        { type: 'WEDDING_GIVE', playerId: hudPlayer.id, cards: discardBag },
                        true
                      );
                    }
                  }}
                  className="mt-4 w-full rounded-xl bg-amber-500 py-2.5 text-sm font-extrabold text-slate-950 disabled:opacity-40"
                >
                  {t.confirm}
                </button>
              </div>
            </div>
          )}

          {/* STEAL_CARD */}
          {pendingHead.type === 'STEAL_CARD' && (
            <div className="fixed inset-0 z-40 flex items-center justify-center bg-slate-950/75 p-4 backdrop-blur-sm">
              <div className="w-full max-w-sm rounded-2xl border border-amber-300/35 bg-[#102b3e] p-4 shadow-2xl">
                <h3 className="font-display text-base font-bold text-amber-200">
                  {t.stealCardPrompt}
                </h3>
                <div className="mt-3 flex flex-col gap-2">
                  {pendingHead.candidateIds.map((cid) => {
                    const p = getPlayer(state, cid);
                    return (
                      <button
                        key={cid}
                        onClick={() =>
                          dispatchWithSfx(
                            { type: 'STEAL_CARD', playerId: hudPlayer.id, targetPlayerId: cid },
                            true
                          )
                        }
                        className="flex items-center justify-between rounded-xl border border-white/15 bg-white/10 px-3 py-2.5 text-sm font-bold hover:bg-amber-500/25"
                      >
                        <span className="flex items-center gap-2">
                          <span
                            className="h-3.5 w-3.5 rounded-full"
                            style={{ backgroundColor: COLOR_HEX[p.color].primary }}
                          />
                          {p.name}
                        </span>
                        <span className="font-mono text-xs text-slate-300">
                          🃏 {getTotalHandCards(p)}
                        </span>
                      </button>
                    );
                  })}
                </div>
              </div>
            </div>
          )}

          {/* AQUEDUCT_CHOICE */}
          {pendingHead.type === 'AQUEDUCT_CHOICE' && (
            <div className="fixed inset-0 z-40 flex items-center justify-center bg-slate-950/75 p-4 backdrop-blur-sm">
              <div className="w-full max-w-sm rounded-2xl border border-emerald-400/40 bg-[#102b3e] p-4 shadow-2xl">
                <h3 className="font-display text-base font-bold text-emerald-200">
                  {t.aqueductPrompt}
                </h3>
                <div className="mt-3 grid grid-cols-5 gap-2">
                  {RESOURCES.map((r) => (
                    <button
                      key={r}
                      disabled={state.bank.resources[r] <= 0}
                      onClick={() =>
                        dispatchWithSfx(
                          { type: 'AQUEDUCT_TAKE', playerId: hudPlayer.id, resource: r },
                          true
                        )
                      }
                      className="flex flex-col items-center rounded-xl border border-white/15 bg-white/10 py-2.5 text-xs font-bold hover:bg-emerald-500/30 disabled:opacity-35"
                    >
                      <span className="text-xl">{CARD_EMOJI[r]}</span>
                      <span className="mt-1">{t.cardNames[r]}</span>
                    </button>
                  ))}
                </div>
              </div>
            </div>
          )}

          {/* BARBARIAN_TIE_REWARD */}
          {pendingHead.type === 'BARBARIAN_TIE_REWARD' && (
            <div className="fixed inset-0 z-40 flex items-center justify-center bg-slate-950/75 p-4 backdrop-blur-sm">
              <div className="w-full max-w-sm rounded-2xl border border-amber-300/40 bg-[#102b3e] p-4 shadow-2xl">
                <h3 className="font-display text-base font-bold text-amber-200">
                  {t.barbarianTiePrompt}
                </h3>
                <div className="mt-3 grid grid-cols-3 gap-2">
                  {TRACKS.map((tr) => (
                    <button
                      key={tr}
                      disabled={state.progressDecks[tr].length === 0}
                      onClick={() =>
                        dispatchWithSfx(
                          {
                            type: 'CHOOSE_BARBARIAN_REWARD_DECK',
                            playerId: hudPlayer.id,
                            deck: tr,
                          },
                          true
                        )
                      }
                      className="rounded-xl border border-white/15 bg-white/10 py-3 text-xs font-extrabold hover:bg-amber-500/30 disabled:opacity-35"
                    >
                      {t.tracks[tr]}
                    </button>
                  ))}
                </div>
              </div>
            </div>
          )}

          {/* DISCARD_PROGRESS_CARD */}
          {pendingHead.type === 'DISCARD_PROGRESS_CARD' && (
            <div className="fixed inset-0 z-40 flex items-center justify-center bg-slate-950/75 p-4 backdrop-blur-sm">
              <div className="w-full max-w-md rounded-2xl border border-rose-400/40 bg-[#102b3e] p-4 shadow-2xl">
                <h3 className="font-display text-base font-bold text-rose-200">
                  {t.discardProgressPrompt}
                </h3>
                <div className="mt-3 flex flex-col gap-2">
                  {hudPlayer.progressCards.map((c) => (
                    <button
                      key={c.id}
                      onClick={() =>
                        dispatchWithSfx(
                          { type: 'DISCARD_PROGRESS_CARD', playerId: hudPlayer.id, cardId: c.id },
                          true
                        )
                      }
                      className="rounded-xl border border-white/15 bg-white/10 p-2.5 text-start text-xs hover:bg-rose-500/30"
                    >
                      <div className="font-bold text-amber-200">{t.progressCards[c.type].name}</div>
                      <div className="text-slate-300">{t.progressCards[c.type].desc}</div>
                    </button>
                  ))}
                </div>
              </div>
            </div>
          )}

          {/* COMMERCIAL HARBOR OFFER / RESPONSE */}
          {pendingHead.type === 'COMMERCIAL_HARBOR_OFFER' && (
            <div className="fixed inset-0 z-40 flex items-center justify-center bg-slate-950/75 p-4 backdrop-blur-sm">
              <div className="w-full max-w-sm rounded-2xl border border-amber-300/40 bg-[#102b3e] p-4 shadow-2xl">
                <h3 className="font-display text-base font-bold text-amber-200">
                  {t.commercialHarborOfferPrompt}
                </h3>
                <div className="mt-3 grid grid-cols-5 gap-2">
                  {RESOURCES.map((r) => (
                    <button
                      key={r}
                      disabled={hudPlayer.resources[r] <= 0}
                      onClick={() =>
                        dispatchWithSfx({
                          type: 'COMMERCIAL_HARBOR_CHOOSE_RESOURCE',
                          playerId: hudPlayer.id,
                          resource: r,
                        })
                      }
                      className="flex flex-col items-center rounded-xl border border-white/15 bg-white/10 py-2 text-xs font-bold hover:bg-amber-500/25 disabled:opacity-35"
                    >
                      <span className="text-lg">{CARD_EMOJI[r]}</span>
                      <span>{hudPlayer.resources[r]}</span>
                    </button>
                  ))}
                </div>
                <button
                  onClick={() =>
                    dispatchWithSfx({
                      type: 'COMMERCIAL_HARBOR_CHOOSE_RESOURCE',
                      playerId: hudPlayer.id,
                      resource: null,
                    })
                  }
                  className="mt-3 w-full rounded-xl bg-white/10 py-2 text-xs font-bold hover:bg-white/20"
                >
                  {t.skip}
                </button>
              </div>
            </div>
          )}

          {pendingHead.type === 'COMMERCIAL_HARBOR_RESPONSE' && (
            <div className="fixed inset-0 z-40 flex items-center justify-center bg-slate-950/75 p-4 backdrop-blur-sm">
              <div className="w-full max-w-sm rounded-2xl border border-amber-300/40 bg-[#102b3e] p-4 shadow-2xl">
                <h3 className="font-display text-base font-bold text-amber-200">
                  {t.commercialHarborRespPrompt} (+1 {CARD_EMOJI[pendingHead.offeredResource]})
                </h3>
                <div className="mt-3 grid grid-cols-3 gap-2">
                  {COMMODITIES.map((c) => (
                    <button
                      key={c}
                      disabled={hudPlayer.commodities[c] <= 0}
                      onClick={() =>
                        dispatchWithSfx({
                          type: 'COMMERCIAL_HARBOR_GIVE_COMMODITY',
                          playerId: hudPlayer.id,
                          commodity: c,
                        })
                      }
                      className="flex flex-col items-center rounded-xl border border-white/15 bg-white/10 py-3 text-xs font-bold hover:bg-amber-500/30 disabled:opacity-35"
                    >
                      <span className="text-xl">{CARD_EMOJI[c]}</span>
                      <span>{t.cardNames[c]}</span>
                    </button>
                  ))}
                </div>
              </div>
            </div>
          )}

          {/* INCOMING TRADE OFFER BANNER */}
          {pendingHead.type === 'TRADE_OFFER' && (
            <div className="fixed inset-x-3 bottom-24 z-40 mx-auto max-w-md rounded-2xl border-2 border-amber-400/70 bg-slate-950/95 p-3.5 shadow-2xl backdrop-blur-md">
              <div className="text-xs font-extrabold text-amber-200">
                {t.incomingTrade}: {getPlayer(state, pendingHead.fromPlayerId).name}
              </div>
              <div className="mt-2 flex items-center justify-center gap-3 text-sm font-bold" dir="ltr">
                <span className="rounded-lg bg-emerald-500/20 px-2.5 py-1 text-emerald-200">
                  +
                  {Object.entries(pendingHead.give)
                    .map(([k, v]) => `${v}${CARD_EMOJI[k as TradeableCard]}`)
                    .join(' ')}
                </span>
                <span>⇄</span>
                <span className="rounded-lg bg-rose-500/20 px-2.5 py-1 text-rose-200">
                  -
                  {Object.entries(pendingHead.want)
                    .map(([k, v]) => `${v}${CARD_EMOJI[k as TradeableCard]}`)
                    .join(' ')}
                </span>
              </div>
              <div className="mt-3 grid grid-cols-2 gap-2">
                <button
                  onClick={() =>
                    dispatchWithSfx({
                      type: 'RESPOND_TRADE',
                      playerId: hudPlayer.id,
                      offerId: pendingHead.offerId,
                      accept: true,
                    })
                  }
                  className="rounded-xl bg-emerald-500 py-2 text-xs font-extrabold text-slate-950"
                >
                  ✓ {t.accept}
                </button>
                <button
                  onClick={() =>
                    dispatchWithSfx({
                      type: 'RESPOND_TRADE',
                      playerId: hudPlayer.id,
                      offerId: pendingHead.offerId,
                      accept: false,
                    })
                  }
                  className="rounded-xl bg-rose-500/25 py-2 text-xs font-bold text-rose-100"
                >
                  ✕ {t.decline}
                </button>
              </div>
            </div>
          )}
        </>
      )}

      {/* CARD PARAMETER PICKER MODAL */}
      {cardParamModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/75 p-4 backdrop-blur-sm">
          <div className="w-full max-w-sm rounded-2xl border border-amber-300/35 bg-[#102b3e] p-4 shadow-2xl">
            <div className="mb-3 flex items-center justify-between">
              <h3 className="font-display text-base font-bold text-amber-200">{t.playCard}</h3>
              <button onClick={() => setCardParamModal(null)}>
                <X className="h-4 w-4" />
              </button>
            </div>

            {(cardParamModal.kind === 'classic_monopoly' ||
              cardParamModal.kind === 'ck_res_monopoly') && (
              <div className="grid grid-cols-5 gap-2">
                {RESOURCES.map((r) => (
                  <button
                    key={r}
                    onClick={() => {
                      if (cardParamModal.kind === 'classic_monopoly') {
                        dispatchWithSfx({
                          type: 'PLAY_CLASSIC_DEV_CARD',
                          playerId: hudPlayer.id,
                          cardId: cardParamModal.cardId,
                          resource1: r,
                        });
                      } else {
                        dispatchWithSfx({
                          type: 'PLAY_PROGRESS_CARD',
                          playerId: hudPlayer.id,
                          cardId: cardParamModal.cardId,
                          resource: r,
                        });
                      }
                      setCardParamModal(null);
                    }}
                    className="flex flex-col items-center rounded-xl bg-white/10 py-2.5 text-xs font-bold hover:bg-amber-500/30"
                  >
                    <span className="text-xl">{CARD_EMOJI[r]}</span>
                    <span>{t.cardNames[r]}</span>
                  </button>
                ))}
              </div>
            )}

            {cardParamModal.kind === 'ck_trade_monopoly' && (
              <div className="grid grid-cols-3 gap-2">
                {COMMODITIES.map((c) => (
                  <button
                    key={c}
                    onClick={() => {
                      dispatchWithSfx({
                        type: 'PLAY_PROGRESS_CARD',
                        playerId: hudPlayer.id,
                        cardId: cardParamModal.cardId,
                        commodity: c,
                      });
                      setCardParamModal(null);
                    }}
                    className="flex flex-col items-center rounded-xl bg-white/10 py-3 text-xs font-bold hover:bg-amber-500/30"
                  >
                    <span className="text-xl">{CARD_EMOJI[c]}</span>
                    <span>{t.cardNames[c]}</span>
                  </button>
                ))}
              </div>
            )}

            {cardParamModal.kind === 'ck_merchant_fleet' && (
              <div className="grid grid-cols-4 gap-2">
                {ALL_TRADEABLE_CARDS.map((tc) => (
                  <button
                    key={tc}
                    onClick={() => {
                      dispatchWithSfx({
                        type: 'PLAY_PROGRESS_CARD',
                        playerId: hudPlayer.id,
                        cardId: cardParamModal.cardId,
                        tradeableCard: tc,
                      });
                      setCardParamModal(null);
                    }}
                    className="flex flex-col items-center rounded-xl bg-white/10 py-2 text-xs font-bold hover:bg-amber-500/30"
                  >
                    <span className="text-lg">{CARD_EMOJI[tc]}</span>
                    <span>{t.cardNames[tc]}</span>
                  </button>
                ))}
              </div>
            )}

            {cardParamModal.kind === 'classic_yop' && (
              <div className="flex flex-col gap-3">
                <div className="grid grid-cols-5 gap-1.5">
                  {RESOURCES.map((r) => (
                    <button
                      key={`r1-${r}`}
                      onClick={() => setCardParamModal({ ...cardParamModal, r1: r })}
                      className={`rounded-lg py-2 text-lg ${
                        cardParamModal.r1 === r ? 'bg-amber-500' : 'bg-white/10'
                      }`}
                    >
                      {CARD_EMOJI[r]}
                    </button>
                  ))}
                </div>
                <div className="grid grid-cols-5 gap-1.5">
                  {RESOURCES.map((r) => (
                    <button
                      key={`r2-${r}`}
                      onClick={() => setCardParamModal({ ...cardParamModal, r2: r })}
                      className={`rounded-lg py-2 text-lg ${
                        cardParamModal.r2 === r ? 'bg-emerald-500' : 'bg-white/10'
                      }`}
                    >
                      {CARD_EMOJI[r]}
                    </button>
                  ))}
                </div>
                <button
                  onClick={() => {
                    dispatchWithSfx({
                      type: 'PLAY_CLASSIC_DEV_CARD',
                      playerId: hudPlayer.id,
                      cardId: cardParamModal.cardId,
                      resource1: cardParamModal.r1,
                      resource2: cardParamModal.r2,
                    });
                    setCardParamModal(null);
                  }}
                  className="rounded-xl bg-amber-500 py-2 text-sm font-extrabold text-slate-950"
                >
                  {t.confirm}
                </button>
              </div>
            )}

            {cardParamModal.kind === 'ck_alchemist' && (
              <div className="flex flex-col gap-3">
                <div className="flex items-center justify-between text-xs font-bold">
                  <span>White Die</span>
                  <div className="flex gap-1" dir="ltr">
                    {[1, 2, 3, 4, 5, 6].map((n) => (
                      <button
                        key={n}
                        onClick={() => setCardParamModal({ ...cardParamModal, w: n })}
                        className={`h-8 w-8 rounded-lg font-mono font-bold ${
                          cardParamModal.w === n
                            ? 'bg-amber-400 text-slate-950'
                            : 'bg-white/10 text-white'
                        }`}
                      >
                        {n}
                      </button>
                    ))}
                  </div>
                </div>
                <div className="flex items-center justify-between text-xs font-bold">
                  <span>Red Die</span>
                  <div className="flex gap-1" dir="ltr">
                    {[1, 2, 3, 4, 5, 6].map((n) => (
                      <button
                        key={n}
                        onClick={() => setCardParamModal({ ...cardParamModal, r: n })}
                        className={`h-8 w-8 rounded-lg font-mono font-bold ${
                          cardParamModal.r === n
                            ? 'bg-rose-500 text-white'
                            : 'bg-white/10 text-white'
                        }`}
                      >
                        {n}
                      </button>
                    ))}
                  </div>
                </div>
                <button
                  onClick={() => {
                    dispatchWithSfx({
                      type: 'PLAY_PROGRESS_CARD',
                      playerId: hudPlayer.id,
                      cardId: cardParamModal.cardId,
                      whiteDie: cardParamModal.w,
                      redDie: cardParamModal.r,
                    });
                    setCardParamModal(null);
                  }}
                  className="rounded-xl bg-amber-500 py-2 text-sm font-extrabold text-slate-950"
                >
                  {t.confirm} ({cardParamModal.w + cardParamModal.r})
                </button>
              </div>
            )}
          </div>
        </div>
      )}

      {/* CITY FLIP CHART MODAL */}
      {showFlipChart && isCK && (
        <CityFlipChartModal
          state={state}
          playerId={hudPlayer.id}
          lang={lang}
          canAct={canMainAct}
          onUpgrade={(track: ImprovementTrack, metroVid?: string) => {
            dispatchWithSfx({
              type: 'UPGRADE_CITY_TRACK',
              playerId: hudPlayer.id,
              track,
              metropolisVertexId: metroVid,
            });
          }}
          onClose={() => setShowFlipChart(false)}
        />
      )}

      {/* TRADE MODAL */}
      {showTradeModal && (
        <TradeModal
          state={state}
          playerId={hudPlayer.id}
          lang={lang}
          onTradeBank={(give, giveAmount, receive) =>
            dispatchWithSfx({
              type: 'TRADE_BANK',
              playerId: hudPlayer.id,
              give,
              giveAmount,
              receive,
            })
          }
          onProposePlayerTrade={(toPlayerId, give, want) =>
            dispatchWithSfx({
              type: 'PROPOSE_TRADE',
              playerId: hudPlayer.id,
              toPlayerId,
              give,
              want,
            })
          }
          onClose={() => setShowTradeModal(false)}
        />
      )}

      {/* BARBARIAN STATUS MODAL (for Mobile Portrait & Detailed view) */}
      {showBarbarianModal && isCK && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/75 p-4 backdrop-blur-sm"
          onClick={() => setShowBarbarianModal(false)}
        >
          <div
            className="w-full max-w-sm rounded-2xl border border-amber-300/35 bg-[#102b3e] p-4 shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between">
              <h3 className="flex items-center gap-2 font-display text-base font-bold text-amber-200">
                <Shield className="h-5 w-5" />
                {t.barbarians}
              </h3>
              <button onClick={() => setShowBarbarianModal(false)}>
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="mt-3 flex justify-between gap-1" dir="ltr">
              {[1, 2, 3, 4, 5, 6, 7].map((step) => (
                <div
                  key={step}
                  className={`flex h-9 w-9 items-center justify-center rounded-full border-2 font-mono text-xs font-extrabold ${
                    state.barbarianPosition === step
                      ? 'border-amber-300 bg-rose-600 text-white scale-110'
                      : state.barbarianPosition > step
                        ? 'border-amber-400/50 bg-amber-500/40 text-amber-100'
                        : 'border-white/15 bg-white/5 text-slate-300'
                  }`}
                >
                  {state.barbarianPosition === step ? '⛵' : step}
                </div>
              ))}
            </div>
            <div className="mt-4 grid grid-cols-2 gap-2 text-center text-xs">
              <div className="rounded-xl bg-white/5 p-2.5">
                <div className="text-slate-300">{t.activeKnights}</div>
                <div className="mt-0.5 font-mono text-xl font-extrabold text-emerald-300">
                  ⚔️ {activeKnightStr}
                </div>
              </div>
              <div className="rounded-xl bg-white/5 p-2.5">
                <div className="text-slate-300">{t.totalCities}</div>
                <div className="mt-0.5 font-mono text-xl font-extrabold text-rose-300">
                  🏰 {barbStrength}
                </div>
              </div>
            </div>
            <div
              className={`mt-3 rounded-xl py-1.5 text-center text-xs font-extrabold ${
                isDefended
                  ? 'bg-emerald-500/20 text-emerald-200'
                  : 'bg-rose-500/25 text-rose-200'
              }`}
            >
              {isDefended ? `✓ ${t.defended}` : `⚠️ ${t.danger}`}
            </div>
          </div>
        </div>
      )}

      {/* PAUSE MENU */}
      {showPauseMenu && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/75 p-4 backdrop-blur-sm"
          onClick={() => setShowPauseMenu(false)}
        >
          <div
            className="flex w-full max-w-xs flex-col gap-2.5 rounded-2xl border border-amber-300/35 bg-[#102b3e] p-4 shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <h3 className="text-center font-display text-lg font-bold text-amber-200">{t.pause}</h3>
            <button
              onClick={() => {
                setShowPauseMenu(false);
                onOpenRules();
              }}
              className="rounded-xl bg-white/10 py-2.5 text-sm font-bold hover:bg-white/20"
            >
              {t.howToPlay}
            </button>
            <button
              onClick={() => {
                setShowPauseMenu(false);
                onOpenSettings();
              }}
              className="rounded-xl bg-white/10 py-2.5 text-sm font-bold hover:bg-white/20"
            >
              {t.settings}
            </button>
            <button
              onClick={() => {
                setShowPauseMenu(false);
                onExitToMenu();
              }}
              className="rounded-xl bg-rose-500/25 py-2.5 text-sm font-bold text-rose-100 hover:bg-rose-500/40"
            >
              {t.saveAndExit}
            </button>
            <button
              onClick={() => setShowPauseMenu(false)}
              className="rounded-xl bg-amber-500 py-2.5 text-sm font-extrabold text-slate-950"
            >
              {t.close}
            </button>
          </div>
        </div>
      )}
    </div>
  );
};
