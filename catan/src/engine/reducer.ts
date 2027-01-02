import {
  ALL_TRADEABLE_CARDS,
  BANK_INITIAL_COMMODITIES,
  BANK_INITIAL_RESOURCES,
  CLASSIC_DEV_DECK_COUNTS,
  COSTS,
  emptyCommodityMap,
  emptyResourceMap,
  EVENT_DIE_FACES,
  isCommodity,
  isResource,
  SCHEMA_VERSION,
  TERRAIN_TO_COMMODITY,
  TERRAIN_TO_RESOURCE,
  TRACK_COMMODITY,
  TRACKS,
} from './constants';
import { pillageCityAtVertex, resolveBarbarianAttack } from './barbarians';
import { generateBoard } from './board';
import {
  addLog,
  calculatePlayerVP,
  canAfford,
  canBuildMorePiece,
  getActivePlayer,
  getBankCardCount,
  getFreeCityVerticesForMetropolis,
  getLegalRobberHexes,
  getNonMetropolisCityVertices,
  getPlayer,
  getPlayerCardCount,
  getPlayerHandCardsList,
  getPlayerHandLimit,
  getPlayerTradeRatio,
  getStealCandidatesOnHex,
  getTotalHandCards,
  isEdgeAvailableForRoad,
  isVertexAvailableForSettlement,
  nextEntityId,
  payCostToBank,
  transferBankToPlayer,
  transferPlayerToBank,
  transferPlayerToPlayer,
} from './helpers';
import {
  canKnightChaseRobber,
  canKnightPerformAction,
  getDisplacedKnightEscapeVertices,
  getLegalKnightBuildVertices,
  getReachableKnightVertices,
  hasKnightSupply,
} from './knights';
import { recomputeLongestRoad } from './longestRoad';
import {
  buildProgressDecks,
  drawProgressCard,
  executePlayProgressCard,
  returnProgressCardToDeck,
} from './progressCards';
import { randomInt, shuffleArray } from './rng';
import type {
  ClassicDevCardType,
  DiceRollResult,
  GameAction,
  GameConfig,
  GameState,
  ImprovementTrack,
  Knight,
  PlayerState,
  ResourceType,
  TradeableCard,
} from './types';

function cloneState(state: GameState): GameState {
  const b = state.board;
  const buildings: GameState['board']['buildings'] = {};
  for (const k in b.buildings) buildings[k] = { ...b.buildings[k] };
  const knights: GameState['board']['knights'] = {};
  for (const k in b.knights) knights[k] = { ...b.knights[k] };

  return {
    ...state,
    board: {
      hexes: b.hexes,
      hexOrder: b.hexOrder,
      vertices: b.vertices,
      vertexOrder: b.vertexOrder,
      edges: b.edges,
      edgeOrder: b.edgeOrder,
      ports: b.ports,
      portOrder: b.portOrder,
      buildings,
      roads: { ...b.roads },
      knights,
      knightByVertex: { ...b.knightByVertex },
    },
    players: state.players.map((p) => ({
      ...p,
      resources: { ...p.resources },
      commodities: { ...p.commodities },
      classicDevCards: p.classicDevCards.map((c) => ({ ...c })),
      progressCards: p.progressCards.map((c) => ({ ...c })),
      cityImprovements: { ...p.cityImprovements },
      rejectedTradeSignatures: [...p.rejectedTradeSignatures],
    })),
    bank: {
      resources: { ...state.bank.resources },
      commodities: { ...state.bank.commodities },
    },
    merchant: { ...state.merchant },
    metropolises: {
      trade: state.metropolises.trade ? { ...state.metropolises.trade } : null,
      politics: state.metropolises.politics ? { ...state.metropolises.politics } : null,
      science: state.metropolises.science ? { ...state.metropolises.science } : null,
    },
    longestRoad: { ...state.longestRoad },
    largestArmy: { ...state.largestArmy },
    classicDevDeck: [...state.classicDevDeck],
    progressDecks: {
      trade: [...state.progressDecks.trade],
      politics: [...state.progressDecks.politics],
      science: [...state.progressDecks.science],
    },
    lastYields: state.lastYields,
    diceStats: { ...state.diceStats },
    pendingActions: state.pendingActions.map((pa) => ({ ...pa })),
    deferredRoll: state.deferredRoll ? { ...state.deferredRoll } : null,
    log: [...state.log],
    vpHistory: [...state.vpHistory],
  };
}

function buildClassicDevDeck(): ClassicDevCardType[] {
  const deck: ClassicDevCardType[] = [];
  for (const [k, count] of Object.entries(CLASSIC_DEV_DECK_COUNTS)) {
    for (let i = 0; i < count; i++) deck.push(k as ClassicDevCardType);
  }
  return deck;
}

export function createInitialGameState(config: GameConfig): GameState {
  let rngState = config.seed || 123456;
  const { board, robberHexId, nextRngState } = generateBoard(rngState, config.mapPreset);
  rngState = nextRngState;

  const classicShuf = shuffleArray(rngState, buildClassicDevDeck());
  rngState = classicShuf.nextState;

  const rawProgress = buildProgressDecks();
  const tradeShuf = shuffleArray(rngState, rawProgress.trade);
  rngState = tradeShuf.nextState;
  const politicsShuf = shuffleArray(rngState, rawProgress.politics);
  rngState = politicsShuf.nextState;
  const scienceShuf = shuffleArray(rngState, rawProgress.science);
  rngState = scienceShuf.nextState;

  const players: PlayerState[] = config.players.map((p) => ({
    id: p.id,
    name: p.name,
    color: p.color,
    isBot: p.isBot,
    difficulty: p.difficulty,
    resources: emptyResourceMap(),
    commodities: emptyCommodityMap(),
    classicDevCards: [],
    playedClassicKnights: 0,
    playedClassicDevThisTurn: false,
    progressCards: [],
    cityImprovements: { trade: 0, politics: 0, science: 0 },
    defenderOfCatanPoints: 0,
    revealedProgressVp: 0,
    tradesOfferedThisTurn: 0,
    rejectedTradeSignatures: [],
  }));

  const diceStats: Record<number, number> = {};
  for (let n = 2; n <= 12; n++) diceStats[n] = 0;

  return {
    schemaVersion: SCHEMA_VERSION,
    gameId: `game_${config.seed}_${Date.now()}`,
    seed: config.seed,
    rngState,
    config,
    phase: 'SETUP_PLACE_SETTLEMENT',
    turnNumber: 1,
    activePlayerIndex: 0,
    setupStep: 0,
    setupLastVertexId: null,
    board,
    players,
    bank: {
      resources: { ...BANK_INITIAL_RESOURCES },
      commodities: { ...BANK_INITIAL_COMMODITIES },
    },
    robberHexId,
    merchant: { hexId: null, ownerId: null },
    barbarianPosition: 0,
    barbariansAttackedOnce: false,
    metropolises: { trade: null, politics: null, science: null },
    longestRoad: { ownerId: null, length: 0 },
    largestArmy: { ownerId: null, count: 0 },
    classicDevDeck: classicShuf.result,
    progressDecks: {
      trade: tradeShuf.result,
      politics: politicsShuf.result,
      science: scienceShuf.result,
    },
    lastDice: null,
    lastYields: [],
    diceStats,
    alchemistChoice: null,
    craneDiscountActive: false,
    medicineDiscountActive: false,
    merchantFleetCard: null,
    pendingActions: [],
    deferredRoll: null,
    log: [{ id: 1, turn: 1, key: 'log.gameStarted' }],
    actionSeq: 0,
    nextIdCounter: 2,
    winnerId: null,
    vpHistory: [
      {
        turn: 0,
        vps: Object.fromEntries(players.map((p) => [p.id, 0])),
      },
    ],
  };
}

/**
 * Checks if the ACTIVE player has reached the victory target.
 * Victory is ONLY awarded during the active player's turn (never off-turn).
 */
function checkActivePlayerVictory(state: GameState): void {
  if (state.phase === 'GAME_OVER') return;
  if (state.phase === 'SETUP_PLACE_SETTLEMENT' || state.phase === 'SETUP_PLACE_ROAD') return;
  const active = getActivePlayer(state);
  const vp = calculatePlayerVP(state, active.id, true);
  if (vp >= state.config.victoryPointsTarget) {
    // Clean up any in-flight displaced knights before clearing pendingActions
    for (const pa of state.pendingActions) {
      if (pa.type === 'DISPLACE_KNIGHT') {
        delete state.board.knights[pa.knightId];
      }
    }
    state.winnerId = active.id;
    state.phase = 'GAME_OVER';
    state.pendingActions = [];
    state.deferredRoll = null;
    addLog(state, 'log.victory', active.id, { vp });
    recordVpSnapshot(state);
  }
}

function recordVpSnapshot(state: GameState): void {
  const vps: Record<string, number> = {};
  for (const p of state.players) {
    vps[p.id] = calculatePlayerVP(state, p.id, true);
  }
  const last = state.vpHistory[state.vpHistory.length - 1];
  if (last && last.turn === state.turnNumber) {
    last.vps = vps;
  } else {
    state.vpHistory.push({ turn: state.turnNumber, vps });
  }
}

function recomputeLargestArmy(state: GameState): void {
  if (state.config.mode !== 'CLASSIC') return;
  const counts = state.players.map((p) => ({ id: p.id, count: p.playedClassicKnights }));
  const max = Math.max(...counts.map((c) => c.count));
  if (max < 3) return;
  if (state.largestArmy.ownerId === null) {
    const winner = counts.find((c) => c.count === max)!;
    state.largestArmy = { ownerId: winner.id, count: max };
  } else if (max > state.largestArmy.count) {
    const winner = counts.find((c) => c.count === max)!;
    state.largestArmy = { ownerId: winner.id, count: max };
  }
}

function stealRandomCard(state: GameState, thiefId: string, victimId: string): void {
  const victim = getPlayer(state, victimId);
  const hand = getPlayerHandCardsList(victim);
  if (hand.length === 0) return;
  const r = randomInt(state.rngState, 0, hand.length - 1);
  state.rngState = r.nextState;
  const stolen = hand[r.value];
  transferPlayerToPlayer(state, victimId, thiefId, stolen, 1);
  addLog(state, 'log.stealCard', thiefId, { target: victim.name });
}

function assignPendingMetropolisIfPossible(state: GameState, playerId: string): void {
  if (state.config.mode !== 'CITIES_AND_KNIGHTS') return;
  for (const track of TRACKS) {
    const holder = state.metropolises[track];
    if (holder && holder.ownerId === playerId && holder.vertexId === null) {
      const freeCities = getFreeCityVerticesForMetropolis(state.board, playerId);
      if (freeCities.length > 0) {
        const vid = freeCities[0];
        holder.vertexId = vid;
        state.board.buildings[vid].metropolis = track;
        addLog(state, 'log.metropolisPlaced', playerId, { track });
      }
    }
  }
}

/**
 * Step 2 of Dice Roll (executed after Event Die progress card discards / Barbarian Attack finish):
 * Handles either 7 (discard + robber) or resource/commodity production + Aqueduct.
 */
function resolveNumberProduction(state: GameState, dice: DiceRollResult): void {
  const total = dice.total;
  state.lastYields = [];

  if (total === 7) {
    // 1. Everyone above hand limit must discard half (rounded down)
    const num = state.players.length;
    for (let offset = 0; offset < num; offset++) {
      const p = state.players[(state.activePlayerIndex + offset) % num];
      const handSize = getTotalHandCards(p);
      const limit = getPlayerHandLimit(state, p.id);
      if (handSize > limit) {
        state.pendingActions.push({
          type: 'DISCARD_CARDS',
          playerId: p.id,
          count: Math.floor(handSize / 2),
          reason: 'SEVEN',
        });
      }
    }

    // 2. Move robber (Classic always; C&K only after first barbarian attack has occurred!)
    const canMoveRobber =
      state.config.mode === 'CLASSIC' || state.barbariansAttackedOnce;
    if (canMoveRobber) {
      state.pendingActions.push({
        type: 'MOVE_ROBBER',
        playerId: getActivePlayer(state).id,
        source: 'SEVEN',
      });
    } else {
      addLog(state, 'log.robberDormant');
    }
    return;
  }

  // Compute total demand per card across all players first (for bank-shortage rule!)
  const demandByCard: Partial<Record<TradeableCard, Record<string, number>>> = {};
  const yieldEntries: Array<{ hexId: string; playerId: string; card: TradeableCard; amount: number }> = [];

  for (const hid of state.board.hexOrder) {
    const hex = state.board.hexes[hid];
    if (hex.numberToken !== total || hid === state.robberHexId) continue;
    const res = TERRAIN_TO_RESOURCE[hex.terrain];
    if (!res) continue;
    const com = state.config.mode === 'CITIES_AND_KNIGHTS' ? TERRAIN_TO_COMMODITY[hex.terrain] : null;

    for (const vid of hex.vertexIds) {
      const b = state.board.buildings[vid];
      if (!b) continue;
      if (b.type === 'settlement') {
        yieldEntries.push({ hexId: hid, playerId: b.ownerId, card: res, amount: 1 });
        if (!demandByCard[res]) demandByCard[res] = {};
        demandByCard[res]![b.ownerId] = (demandByCard[res]![b.ownerId] ?? 0) + 1;
      } else {
        // City
        if (com) {
          // C&K: 1 resource + 1 commodity
          yieldEntries.push({ hexId: hid, playerId: b.ownerId, card: res, amount: 1 });
          if (!demandByCard[res]) demandByCard[res] = {};
          demandByCard[res]![b.ownerId] = (demandByCard[res]![b.ownerId] ?? 0) + 1;

          yieldEntries.push({ hexId: hid, playerId: b.ownerId, card: com, amount: 1 });
          if (!demandByCard[com]) demandByCard[com] = {};
          demandByCard[com]![b.ownerId] = (demandByCard[com]![b.ownerId] ?? 0) + 1;
        } else {
          // Classic (or C&K hills/fields): 2 resources
          yieldEntries.push({ hexId: hid, playerId: b.ownerId, card: res, amount: 2 });
          if (!demandByCard[res]) demandByCard[res] = {};
          demandByCard[res]![b.ownerId] = (demandByCard[res]![b.ownerId] ?? 0) + 2;
        }
      }
    }
  }

  const receivedAnyByPlayer: Record<string, boolean> = {};
  for (const p of state.players) receivedAnyByPlayer[p.id] = false;

  // Apply bank-shortage rule per card type
  const allowedCard: Partial<Record<TradeableCard, boolean>> = {};
  for (const card of ALL_TRADEABLE_CARDS) {
    const perPlayer = demandByCard[card];
    if (!perPlayer) continue;
    const claimants = Object.keys(perPlayer);
    const totalDemand = Object.values(perPlayer).reduce((a, b) => a + b, 0);
    const bankAvail = getBankCardCount(state, card);

    if (bankAvail >= totalDemand) {
      allowedCard[card] = true;
    } else if (claimants.length === 1 && bankAvail > 0) {
      // Single claimant gets whatever remains in the bank
      allowedCard[card] = true;
    } else {
      // Multiple claimants and insufficient bank -> nobody receives this card!
      allowedCard[card] = false;
      addLog(state, 'log.bankShortage', undefined, { card });
    }
  }

  for (const entry of yieldEntries) {
    if (!allowedCard[entry.card]) continue;
    const got = transferBankToPlayer(state, entry.playerId, entry.card, entry.amount);
    if (got > 0) {
      receivedAnyByPlayer[entry.playerId] = true;
      state.lastYields.push({ ...entry, amount: got });
    }
  }

  // Aqueduct (C&K Science Level 3): any player who received 0 resources AND 0 commodities on a non-7 roll
  if (state.config.mode === 'CITIES_AND_KNIGHTS') {
    const num = state.players.length;
    for (let offset = 0; offset < num; offset++) {
      const p = state.players[(state.activePlayerIndex + offset) % num];
      if (p.cityImprovements.science >= 3 && !receivedAnyByPlayer[p.id]) {
        const anyResourceInBank =
          state.bank.resources.wood > 0 ||
          state.bank.resources.brick > 0 ||
          state.bank.resources.sheep > 0 ||
          state.bank.resources.wheat > 0 ||
          state.bank.resources.ore > 0;
        if (anyResourceInBank) {
          state.pendingActions.push({
            type: 'AQUEDUCT_CHOICE',
            playerId: p.id,
          });
        }
      }
    }
  }
}

function advanceDeferredRollIfReady(state: GameState): void {
  if (state.pendingActions.length > 0 || !state.deferredRoll) return;
  const deferred = state.deferredRoll;
  state.deferredRoll = null;
  resolveNumberProduction(state, deferred.dice);
}

/**
 * Pure Reducer: applies any legal GameAction and returns a brand-new immutable GameState.
 */
export function applyAction(prevState: GameState, action: GameAction): GameState {
  if (prevState.phase === 'GAME_OVER') {
    throw new Error('Cannot apply actions after GAME_OVER');
  }

  const state = cloneState(prevState);
  state.actionSeq += 1;

  // Handle pending action queue first if non-empty
  if (state.pendingActions.length > 0) {
    const head = state.pendingActions[0];
    if (head.playerId !== action.playerId) {
      throw new Error(`Expected pending action from ${head.playerId}, got ${action.playerId}`);
    }

    switch (head.type) {
      case 'DISCARD_CARDS': {
        if (action.type !== 'DISCARD_CARDS') throw new Error('Expected DISCARD_CARDS');
        let sum = 0;
        for (const [k, v] of Object.entries(action.cards)) {
          if (!v || v <= 0) continue;
          sum += v;
        }
        if (sum !== head.count) {
          throw new Error(`Must discard exactly ${head.count} cards, got ${sum}`);
        }
        for (const [k, v] of Object.entries(action.cards)) {
          if (!v || v <= 0) continue;
          transferPlayerToBank(state, action.playerId, k as TradeableCard, v);
        }
        addLog(state, 'log.discarded', action.playerId, { count: sum });
        state.pendingActions.shift();
        break;
      }

      case 'MOVE_ROBBER': {
        if (action.type !== 'MOVE_ROBBER') throw new Error('Expected MOVE_ROBBER');
        const legalHexes = getLegalRobberHexes(state, action.playerId);
        if (!legalHexes.includes(action.hexId)) {
          throw new Error(`Illegal robber destination: ${action.hexId}`);
        }
        state.robberHexId = action.hexId;
        state.pendingActions.shift();
        addLog(state, 'log.robberMoved', action.playerId);

        const candidates = getStealCandidatesOnHex(state, action.hexId, action.playerId);
        if (head.source === 'BISHOP') {
          // Bishop steals 1 random card from EVERY adjacent opponent with cards
          for (const victimId of candidates) {
            stealRandomCard(state, action.playerId, victimId);
          }
        } else if (candidates.length === 1) {
          stealRandomCard(state, action.playerId, candidates[0]);
        } else if (candidates.length > 1) {
          state.pendingActions.unshift({
            type: 'STEAL_CARD',
            playerId: action.playerId,
            hexId: action.hexId,
            candidateIds: candidates,
          });
        }
        break;
      }

      case 'STEAL_CARD': {
        if (action.type !== 'STEAL_CARD') throw new Error('Expected STEAL_CARD');
        if (!head.candidateIds.includes(action.targetPlayerId)) {
          throw new Error(`Invalid steal target ${action.targetPlayerId}`);
        }
        stealRandomCard(state, action.playerId, action.targetPlayerId);
        state.pendingActions.shift();
        break;
      }

      case 'AQUEDUCT_CHOICE': {
        if (action.type !== 'AQUEDUCT_TAKE') throw new Error('Expected AQUEDUCT_TAKE');
        if (state.bank.resources[action.resource] <= 0) {
          throw new Error(`Bank has no ${action.resource} for Aqueduct`);
        }
        transferBankToPlayer(state, action.playerId, action.resource, 1);
        addLog(state, 'log.aqueduct', action.playerId, { resource: action.resource });
        state.pendingActions.shift();
        break;
      }

      case 'BARBARIAN_PILLAGE_CHOICE': {
        if (action.type !== 'PILLAGE_CITY') throw new Error('Expected PILLAGE_CITY');
        pillageCityAtVertex(state, action.playerId, action.vertexId);
        state.pendingActions.shift();
        break;
      }

      case 'BARBARIAN_TIE_REWARD': {
        if (action.type !== 'CHOOSE_BARBARIAN_REWARD_DECK') {
          throw new Error('Expected CHOOSE_BARBARIAN_REWARD_DECK');
        }
        state.pendingActions.shift();
        drawProgressCard(state, action.playerId, action.deck);
        break;
      }

      case 'DISCARD_PROGRESS_CARD': {
        if (action.type !== 'DISCARD_PROGRESS_CARD') {
          throw new Error('Expected DISCARD_PROGRESS_CARD');
        }
        const player = getPlayer(state, action.playerId);
        const idx = player.progressCards.findIndex((c) => c.id === action.cardId);
        if (idx === -1) throw new Error('Progress card not found in hand');
        const removed = player.progressCards.splice(idx, 1)[0];
        returnProgressCardToDeck(state, removed);
        addLog(state, 'log.progressDiscard', action.playerId);
        state.pendingActions.shift();
        break;
      }

      case 'DISPLACE_KNIGHT': {
        if (action.type !== 'RESOLVE_DISPLACE_KNIGHT') {
          throw new Error('Expected RESOLVE_DISPLACE_KNIGHT');
        }
        const knight = state.board.knights[head.knightId];
        if (!knight) throw new Error('Displaced knight missing');
        if (action.targetVertexId === null) {
          delete state.board.knights[head.knightId];
        } else {
          if (!head.legalVertexIds.includes(action.targetVertexId)) {
            throw new Error(`Illegal escape vertex ${action.targetVertexId}`);
          }
          knight.vertexId = action.targetVertexId;
          state.board.knightByVertex[action.targetVertexId] = knight.id;
        }
        recomputeLongestRoad(state);
        state.pendingActions.shift();
        break;
      }

      case 'PLACE_ROAD_FREE': {
        if (action.type === 'SKIP_FREE_ROAD') {
          state.pendingActions.shift();
          break;
        }
        if (action.type !== 'PLACE_FREE_ROAD') throw new Error('Expected PLACE_FREE_ROAD');
        if (!canBuildMorePiece(state.board, action.playerId, 'road')) {
          throw new Error('No roads left in supply');
        }
        if (!isEdgeAvailableForRoad(state.board, action.edgeId, action.playerId)) {
          throw new Error(`Illegal road edge ${action.edgeId}`);
        }
        state.board.roads[action.edgeId] = action.playerId;
        recomputeLongestRoad(state);
        addLog(state, 'log.buildRoad', action.playerId);
        if (head.remaining <= 1 || !canBuildMorePiece(state.board, action.playerId, 'road')) {
          state.pendingActions.shift();
        } else {
          // Check if any legal road edge still exists
          const anyLegal = state.board.edgeOrder.some((eid) =>
            isEdgeAvailableForRoad(state.board, eid, action.playerId)
          );
          if (anyLegal) {
            head.remaining -= 1;
          } else {
            state.pendingActions.shift();
          }
        }
        break;
      }

      case 'DIPLOMAT_RELOCATE_ROAD': {
        if (action.type !== 'DIPLOMAT_PLACE_ROAD') throw new Error('Expected DIPLOMAT_PLACE_ROAD');
        if (action.edgeId !== null) {
          if (!isEdgeAvailableForRoad(state.board, action.edgeId, action.playerId)) {
            throw new Error(`Illegal diplomat road edge ${action.edgeId}`);
          }
          state.board.roads[action.edgeId] = action.playerId;
          recomputeLongestRoad(state);
        }
        state.pendingActions.shift();
        break;
      }

      case 'WEDDING_GIVE_CARDS': {
        if (action.type !== 'WEDDING_GIVE') throw new Error('Expected WEDDING_GIVE');
        let sum = 0;
        for (const v of Object.values(action.cards)) {
          if (v && v > 0) sum += v;
        }
        if (sum !== head.count) {
          throw new Error(`Wedding requires giving ${head.count} cards, got ${sum}`);
        }
        for (const [k, v] of Object.entries(action.cards)) {
          if (!v || v <= 0) continue;
          transferPlayerToPlayer(state, action.playerId, head.toPlayerId, k as TradeableCard, v);
        }
        state.pendingActions.shift();
        break;
      }

      case 'DESERTER_REMOVE_KNIGHT': {
        if (action.type !== 'DESERTER_CHOOSE_KNIGHT') {
          throw new Error('Expected DESERTER_CHOOSE_KNIGHT');
        }
        const k = state.board.knights[action.knightId];
        if (!k || k.ownerId !== action.playerId) {
          throw new Error('Invalid knight for Deserter removal');
        }
        delete state.board.knightByVertex[k.vertexId];
        delete state.board.knights[k.id];
        recomputeLongestRoad(state);
        state.pendingActions.shift();
        state.pendingActions.unshift({
          type: 'DESERTER_PLACE_KNIGHT',
          playerId: head.casterId,
          level: k.level,
          active: k.active,
        });
        break;
      }

      case 'DESERTER_PLACE_KNIGHT': {
        if (action.type !== 'DESERTER_PLACE_KNIGHT') {
          throw new Error('Expected DESERTER_PLACE_KNIGHT');
        }
        state.pendingActions.shift();
        if (action.vertexId !== null) {
          const legalVerts = getLegalKnightBuildVertices(state.board, action.playerId);
          if (!legalVerts.includes(action.vertexId)) {
            throw new Error(`Illegal Deserter knight placement ${action.vertexId}`);
          }
          // Determine highest available supply level <= head.level
          let placeLevel: 1 | 2 | 3 | null = null;
          for (let l = head.level; l >= 1; l--) {
            if (hasKnightSupply(state.board, action.playerId, l as 1 | 2 | 3)) {
              placeLevel = l as 1 | 2 | 3;
              break;
            }
          }
          if (placeLevel !== null) {
            const newKnight: Knight = {
              id: nextEntityId(state, 'kn'),
              ownerId: action.playerId,
              level: placeLevel,
              active: head.active,
              vertexId: action.vertexId,
              activatedThisTurn: false,
              promotedThisTurn: false,
              actedThisTurn: false,
            };
            state.board.knights[newKnight.id] = newKnight;
            state.board.knightByVertex[action.vertexId] = newKnight.id;
            recomputeLongestRoad(state);
          }
        }
        break;
      }

      case 'COMMERCIAL_HARBOR_OFFER': {
        if (action.type !== 'COMMERCIAL_HARBOR_CHOOSE_RESOURCE') {
          throw new Error('Expected COMMERCIAL_HARBOR_CHOOSE_RESOURCE');
        }
        const targetId = head.targetIds[head.currentIndex];
        const remaining = head.targetIds.slice(head.currentIndex + 1);
        state.pendingActions.shift();

        if (action.resource !== null) {
          const caster = getPlayer(state, action.playerId);
          if (caster.resources[action.resource] <= 0) {
            throw new Error(`Caster does not have ${action.resource}`);
          }
          state.pendingActions.unshift({
            type: 'COMMERCIAL_HARBOR_RESPONSE',
            playerId: targetId,
            casterId: action.playerId,
            offeredResource: action.resource,
            remainingTargetIds: remaining,
          });
        } else if (remaining.length > 0) {
          state.pendingActions.unshift({
            type: 'COMMERCIAL_HARBOR_OFFER',
            playerId: action.playerId,
            targetIds: remaining,
            currentIndex: 0,
          });
        }
        break;
      }

      case 'COMMERCIAL_HARBOR_RESPONSE': {
        if (action.type !== 'COMMERCIAL_HARBOR_GIVE_COMMODITY') {
          throw new Error('Expected COMMERCIAL_HARBOR_GIVE_COMMODITY');
        }
        const target = getPlayer(state, action.playerId);
        if (target.commodities[action.commodity] <= 0) {
          throw new Error(`Target does not have commodity ${action.commodity}`);
        }
        transferPlayerToPlayer(state, head.casterId, action.playerId, head.offeredResource, 1);
        transferPlayerToPlayer(state, action.playerId, head.casterId, action.commodity, 1);
        state.pendingActions.shift();

        const caster = getPlayer(state, head.casterId);
        const hasRes =
          caster.resources.wood +
            caster.resources.brick +
            caster.resources.sheep +
            caster.resources.wheat +
            caster.resources.ore >
          0;
        const nextTargets = head.remainingTargetIds.filter((tid) => {
          const tp = getPlayer(state, tid);
          return tp.commodities.cloth + tp.commodities.coin + tp.commodities.paper > 0;
        });
        if (hasRes && nextTargets.length > 0) {
          state.pendingActions.unshift({
            type: 'COMMERCIAL_HARBOR_OFFER',
            playerId: head.casterId,
            targetIds: nextTargets,
            currentIndex: 0,
          });
        }
        break;
      }

      case 'TRADE_OFFER': {
        if (action.type !== 'RESPOND_TRADE' || action.offerId !== head.offerId) {
          throw new Error('Expected RESPOND_TRADE for active offer');
        }
        state.pendingActions.shift();
        const proposer = getPlayer(state, head.fromPlayerId);
        const responder = getPlayer(state, head.toPlayerId);
        if (action.accept && canAfford(proposer, head.give) && canAfford(responder, head.want)) {
          for (const [k, v] of Object.entries(head.give)) {
            if (v && v > 0) transferPlayerToPlayer(state, proposer.id, responder.id, k as TradeableCard, v);
          }
          for (const [k, v] of Object.entries(head.want)) {
            if (v && v > 0) transferPlayerToPlayer(state, responder.id, proposer.id, k as TradeableCard, v);
          }
          addLog(state, 'log.tradeAccepted', responder.id, { with: proposer.name });
        } else {
          const sig = JSON.stringify({ to: head.toPlayerId, g: head.give, w: head.want });
          proposer.rejectedTradeSignatures.push(sig);
          addLog(state, 'log.tradeDeclined', responder.id, { with: proposer.name });
        }
        break;
      }
    }

    advanceDeferredRollIfReady(state);
    checkActivePlayerVictory(state);
    return state;
  }

  // Normal active-player turn actions
  const activePlayer = getActivePlayer(state);
  if (action.playerId !== activePlayer.id) {
    throw new Error(`Not ${action.playerId}'s turn (active is ${activePlayer.id})`);
  }

  switch (action.type) {
    case 'SETUP_PLACE_SETTLEMENT': {
      if (state.phase !== 'SETUP_PLACE_SETTLEMENT') {
        throw new Error('Not in SETUP_PLACE_SETTLEMENT phase');
      }
      if (!isVertexAvailableForSettlement(state.board, action.vertexId, activePlayer.id, false)) {
        throw new Error(`Vertex ${action.vertexId} unavailable for setup`);
      }
      const numPlayers = state.players.length;
      const isSecondRound = state.setupStep >= numPlayers;
      const buildingType =
        isSecondRound && state.config.mode === 'CITIES_AND_KNIGHTS' ? 'city' : 'settlement';

      state.board.buildings[action.vertexId] = {
        type: buildingType,
        ownerId: activePlayer.id,
        hasWall: false,
        metropolis: null,
      };
      state.setupLastVertexId = action.vertexId;
      state.phase = 'SETUP_PLACE_ROAD';
      addLog(
        state,
        buildingType === 'city' ? 'log.setupCity' : 'log.setupSettlement',
        activePlayer.id
      );

      // Second round yields 1 RESOURCE (never commodities!) from each adjacent non-desert hex
      state.lastYields = [];
      if (isSecondRound) {
        const v = state.board.vertices[action.vertexId];
        for (const hid of v.hexIds) {
          const res = TERRAIN_TO_RESOURCE[state.board.hexes[hid].terrain];
          if (res) {
            const got = transferBankToPlayer(state, activePlayer.id, res, 1);
            if (got > 0) {
              state.lastYields.push({
                hexId: hid,
                playerId: activePlayer.id,
                card: res,
                amount: got,
              });
            }
          }
        }
      }
      break;
    }

    case 'SETUP_PLACE_ROAD': {
      if (state.phase !== 'SETUP_PLACE_ROAD' || !state.setupLastVertexId) {
        throw new Error('Not in SETUP_PLACE_ROAD phase');
      }
      if (
        !isEdgeAvailableForRoad(
          state.board,
          action.edgeId,
          activePlayer.id,
          state.setupLastVertexId
        )
      ) {
        throw new Error(`Edge ${action.edgeId} unavailable for setup road`);
      }
      state.board.roads[action.edgeId] = activePlayer.id;
      state.setupLastVertexId = null;
      state.lastYields = [];
      state.setupStep += 1;

      const numPlayers = state.players.length;
      if (state.setupStep < numPlayers) {
        state.activePlayerIndex = state.setupStep;
        state.phase = 'SETUP_PLACE_SETTLEMENT';
      } else if (state.setupStep < numPlayers * 2) {
        state.activePlayerIndex = numPlayers * 2 - 1 - state.setupStep;
        state.phase = 'SETUP_PLACE_SETTLEMENT';
      } else {
        state.activePlayerIndex = 0;
        state.phase = 'PRE_ROLL';
        recordVpSnapshot(state);
        addLog(state, 'log.setupComplete');
      }
      break;
    }

    case 'ROLL_DICE': {
      if (state.phase !== 'PRE_ROLL') throw new Error('Can only roll dice in PRE_ROLL');

      let whiteDie: number;
      let redDie: number;
      if (state.alchemistChoice) {
        whiteDie = state.alchemistChoice.whiteDie;
        redDie = state.alchemistChoice.redDie;
        state.alchemistChoice = null;
      } else {
        const r1 = randomInt(state.rngState, 1, 6);
        const r2 = randomInt(r1.nextState, 1, 6);
        whiteDie = r1.value;
        redDie = r2.value;
        state.rngState = r2.nextState;
      }

      const dice: DiceRollResult = {
        whiteDie,
        redDie,
        total: whiteDie + redDie,
      };

      if (state.config.mode === 'CITIES_AND_KNIGHTS') {
        const evR = randomInt(state.rngState, 0, EVENT_DIE_FACES.length - 1);
        state.rngState = evR.nextState;
        dice.eventDie = EVENT_DIE_FACES[evR.value];
      }

      state.lastDice = dice;
      state.diceStats[dice.total] = (state.diceStats[dice.total] ?? 0) + 1;
      state.phase = 'MAIN';
      addLog(state, 'log.rollDice', activePlayer.id, {
        total: dice.total,
        event: dice.eventDie ?? 'none',
      });

      // Step 1 (C&K): Resolve Event Die BEFORE number production / 7!
      if (state.config.mode === 'CITIES_AND_KNIGHTS' && dice.eventDie) {
        if (dice.eventDie === 'barbarian') {
          state.barbarianPosition += 1;
          addLog(state, 'log.barbarianAdvance', undefined, { pos: state.barbarianPosition });
          if (state.barbarianPosition >= 7) {
            resolveBarbarianAttack(state);
          }
        } else {
          // City Gate (trade / politics / science): draw clockwise if redDie <= trackLevel + 1
          const track = dice.eventDie;
          const num = state.players.length;
          for (let offset = 0; offset < num; offset++) {
            const p = state.players[(state.activePlayerIndex + offset) % num];
            const lvl = p.cityImprovements[track];
            if (lvl >= 1 && dice.redDie <= lvl + 1) {
              drawProgressCard(state, p.id, track);
            }
          }
        }
      }

      // If Event Die / Barbarian Attack created pending interactions (e.g. pillage choice, tie reward, 5th card discard),
      // defer resource/7 resolution until those finish!
      if (state.pendingActions.length > 0) {
        state.deferredRoll = { dice, stage: 'AFTER_BARBARIAN_ATTACK' };
      } else {
        resolveNumberProduction(state, dice);
      }
      break;
    }

    case 'BUILD_ROAD': {
      if (state.phase !== 'MAIN') throw new Error('Can only build in MAIN');
      if (!canBuildMorePiece(state.board, activePlayer.id, 'road')) {
        throw new Error('Max roads reached');
      }
      if (!canAfford(activePlayer, COSTS.road)) throw new Error('Cannot afford road');
      if (!isEdgeAvailableForRoad(state.board, action.edgeId, activePlayer.id)) {
        throw new Error('Illegal road edge');
      }
      payCostToBank(state, activePlayer.id, COSTS.road);
      state.board.roads[action.edgeId] = activePlayer.id;
      recomputeLongestRoad(state);
      addLog(state, 'log.buildRoad', activePlayer.id);
      break;
    }

    case 'BUILD_SETTLEMENT': {
      if (state.phase !== 'MAIN') throw new Error('Can only build in MAIN');
      if (!canBuildMorePiece(state.board, activePlayer.id, 'settlement')) {
        throw new Error('Max settlements reached');
      }
      if (!canAfford(activePlayer, COSTS.settlement)) throw new Error('Cannot afford settlement');
      if (!isVertexAvailableForSettlement(state.board, action.vertexId, activePlayer.id, true)) {
        throw new Error('Illegal settlement vertex');
      }
      payCostToBank(state, activePlayer.id, COSTS.settlement);
      state.board.buildings[action.vertexId] = {
        type: 'settlement',
        ownerId: activePlayer.id,
        hasWall: false,
        metropolis: null,
      };
      recomputeLongestRoad(state); // Settlement may break an opponent's road!
      addLog(state, 'log.buildSettlement', activePlayer.id);
      break;
    }

    case 'BUILD_CITY': {
      if (state.phase !== 'MAIN') throw new Error('Can only build in MAIN');
      if (!canBuildMorePiece(state.board, activePlayer.id, 'city')) {
        throw new Error('Max cities reached');
      }
      const b = state.board.buildings[action.vertexId];
      if (!b || b.ownerId !== activePlayer.id || b.type !== 'settlement') {
        throw new Error('Must upgrade own settlement to city');
      }
      const cost = state.medicineDiscountActive ? COSTS.cityMedicine : COSTS.city;
      if (!canAfford(activePlayer, cost)) throw new Error('Cannot afford city');
      payCostToBank(state, activePlayer.id, cost);
      state.medicineDiscountActive = false;
      state.board.buildings[action.vertexId] = {
        type: 'city',
        ownerId: activePlayer.id,
        hasWall: false,
        metropolis: null,
      };
      assignPendingMetropolisIfPossible(state, activePlayer.id);
      addLog(state, 'log.buildCity', activePlayer.id);
      break;
    }

    case 'BUILD_CITY_WALL': {
      if (state.config.mode !== 'CITIES_AND_KNIGHTS' || state.phase !== 'MAIN') {
        throw new Error('City walls only in C&K MAIN phase');
      }
      if (!canBuildMorePiece(state.board, activePlayer.id, 'cityWall')) {
        throw new Error('Max city walls reached');
      }
      const b = state.board.buildings[action.vertexId];
      if (!b || b.ownerId !== activePlayer.id || b.type !== 'city' || b.hasWall) {
        throw new Error('Invalid city for wall');
      }
      if (!canAfford(activePlayer, COSTS.cityWall)) throw new Error('Cannot afford city wall');
      payCostToBank(state, activePlayer.id, COSTS.cityWall);
      b.hasWall = true;
      addLog(state, 'log.buildCityWall', activePlayer.id);
      break;
    }

    case 'BUY_CLASSIC_DEV_CARD': {
      if (state.config.mode !== 'CLASSIC' || state.phase !== 'MAIN') {
        throw new Error('Classic dev cards only in CLASSIC MAIN');
      }
      if (state.classicDevDeck.length === 0) throw new Error('Dev deck empty');
      if (!canAfford(activePlayer, COSTS.classicDevCard)) throw new Error('Cannot afford dev card');
      payCostToBank(state, activePlayer.id, COSTS.classicDevCard);
      const cardType = state.classicDevDeck.shift()!;
      activePlayer.classicDevCards.push({
        id: nextEntityId(state, 'dc'),
        type: cardType,
        boughtTurn: state.turnNumber,
      });
      addLog(state, 'log.buyClassicDev', activePlayer.id);
      break;
    }

    case 'PLAY_CLASSIC_DEV_CARD': {
      if (state.config.mode !== 'CLASSIC') throw new Error('Classic dev cards only in CLASSIC');
      if (state.phase !== 'PRE_ROLL' && state.phase !== 'MAIN') {
        throw new Error('Cannot play dev card right now');
      }
      if (activePlayer.playedClassicDevThisTurn) {
        throw new Error('Already played a development card this turn');
      }
      const idx = activePlayer.classicDevCards.findIndex((c) => c.id === action.cardId);
      if (idx === -1) throw new Error('Dev card not in hand');
      const card = activePlayer.classicDevCards[idx];
      if (card.type === 'victory_point') throw new Error('VP cards are scored automatically');
      if (card.boughtTurn === state.turnNumber) {
        throw new Error('Cannot play classic dev card on the turn it was bought');
      }

      activePlayer.classicDevCards.splice(idx, 1);
      activePlayer.playedClassicDevThisTurn = true;
      addLog(state, 'log.playClassicDev', activePlayer.id, { card: card.type });

      switch (card.type) {
        case 'knight': {
          activePlayer.playedClassicKnights += 1;
          recomputeLargestArmy(state);
          state.pendingActions.push({
            type: 'MOVE_ROBBER',
            playerId: activePlayer.id,
            source: 'CLASSIC_KNIGHT',
          });
          break;
        }
        case 'road_building': {
          if (canBuildMorePiece(state.board, activePlayer.id, 'road')) {
            const anyLegal = state.board.edgeOrder.some((eid) =>
              isEdgeAvailableForRoad(state.board, eid, activePlayer.id)
            );
            if (anyLegal) {
              state.pendingActions.push({
                type: 'PLACE_ROAD_FREE',
                playerId: activePlayer.id,
                remaining: 2,
              });
            }
          }
          break;
        }
        case 'year_of_plenty': {
          const r1: ResourceType = action.resource1 ?? 'wheat';
          const r2: ResourceType = action.resource2 ?? 'ore';
          transferBankToPlayer(state, activePlayer.id, r1, 1);
          transferBankToPlayer(state, activePlayer.id, r2, 1);
          break;
        }
        case 'monopoly': {
          const res: ResourceType = action.resource1 ?? 'wheat';
          for (const opp of state.players) {
            if (opp.id === activePlayer.id) continue;
            const amt = opp.resources[res];
            if (amt > 0) {
              transferPlayerToPlayer(state, opp.id, activePlayer.id, res, amt);
            }
          }
          break;
        }
      }
      break;
    }

    case 'UPGRADE_CITY_TRACK': {
      if (state.config.mode !== 'CITIES_AND_KNIGHTS' || state.phase !== 'MAIN') {
        throw new Error('City upgrades only in C&K MAIN');
      }
      const hasAnyCity = Object.values(state.board.buildings).some(
        (b) => b.ownerId === activePlayer.id && b.type === 'city'
      );
      if (!hasAnyCity) throw new Error('Need at least one city to upgrade');
      const curLvl = activePlayer.cityImprovements[action.track];
      if (curLvl >= 5) throw new Error('Track already max level');

      const nextLvl = curLvl + 1;
      const commodity = TRACK_COMMODITY[action.track];
      const costAmount = state.craneDiscountActive ? Math.max(0, nextLvl - 1) : nextLvl;
      if (activePlayer.commodities[commodity] < costAmount) {
        throw new Error('Cannot afford city upgrade');
      }
      if (costAmount > 0) {
        transferPlayerToBank(state, activePlayer.id, commodity, costAmount);
      }
      state.craneDiscountActive = false;
      activePlayer.cityImprovements[action.track] = nextLvl;
      addLog(state, 'log.upgradeCity', activePlayer.id, { track: action.track, level: nextLvl });

      // Handle Metropolis acquisition (Level 4 first-comer, Level 5 permanent steal/lock)
      const holder = state.metropolises[action.track];
      if (nextLvl === 4 && holder === null) {
        const freeCities = getFreeCityVerticesForMetropolis(state.board, activePlayer.id);
        const targetVid =
          action.metropolisVertexId && freeCities.includes(action.metropolisVertexId)
            ? action.metropolisVertexId
            : freeCities[0] ?? null;
        state.metropolises[action.track] = {
          ownerId: activePlayer.id,
          vertexId: targetVid,
          locked: false,
        };
        if (targetVid) {
          state.board.buildings[targetVid].metropolis = action.track;
          addLog(state, 'log.metropolisPlaced', activePlayer.id, { track: action.track });
        }
      } else if (nextLvl === 5 && (!holder || !holder.locked)) {
        if (holder && holder.ownerId === activePlayer.id) {
          holder.locked = true;
          if (!holder.vertexId) assignPendingMetropolisIfPossible(state, activePlayer.id);
        } else {
          // Remove from previous owner's city if any
          if (holder && holder.vertexId && state.board.buildings[holder.vertexId]) {
            state.board.buildings[holder.vertexId].metropolis = null;
          }
          const freeCities = getFreeCityVerticesForMetropolis(state.board, activePlayer.id);
          const targetVid =
            action.metropolisVertexId && freeCities.includes(action.metropolisVertexId)
              ? action.metropolisVertexId
              : freeCities[0] ?? null;
          state.metropolises[action.track] = {
            ownerId: activePlayer.id,
            vertexId: targetVid,
            locked: true,
          };
          if (targetVid) {
            state.board.buildings[targetVid].metropolis = action.track;
            addLog(state, 'log.metropolisStolen', activePlayer.id, { track: action.track });
          }
        }
      }
      break;
    }

    case 'BUILD_KNIGHT': {
      if (state.config.mode !== 'CITIES_AND_KNIGHTS' || state.phase !== 'MAIN') {
        throw new Error('Knights only in C&K MAIN');
      }
      if (!hasKnightSupply(state.board, activePlayer.id, 1)) {
        throw new Error('No basic knights left in supply');
      }
      if (!canAfford(activePlayer, COSTS.knightBuild)) throw new Error('Cannot afford knight');
      const legalVerts = getLegalKnightBuildVertices(state.board, activePlayer.id);
      if (!legalVerts.includes(action.vertexId)) throw new Error('Illegal knight vertex');

      payCostToBank(state, activePlayer.id, COSTS.knightBuild);
      const knight: Knight = {
        id: nextEntityId(state, 'kn'),
        ownerId: activePlayer.id,
        level: 1,
        active: false,
        vertexId: action.vertexId,
        activatedThisTurn: false,
        promotedThisTurn: false,
        actedThisTurn: false,
      };
      state.board.knights[knight.id] = knight;
      state.board.knightByVertex[action.vertexId] = knight.id;
      recomputeLongestRoad(state); // Knight breaks opponent roads!
      addLog(state, 'log.buildKnight', activePlayer.id);
      break;
    }

    case 'ACTIVATE_KNIGHT': {
      if (state.config.mode !== 'CITIES_AND_KNIGHTS' || state.phase !== 'MAIN') {
        throw new Error('Knights only in C&K MAIN');
      }
      const k = state.board.knights[action.knightId];
      if (!k || k.ownerId !== activePlayer.id || k.active) {
        throw new Error('Invalid knight to activate');
      }
      if (!canAfford(activePlayer, COSTS.knightActivate)) {
        throw new Error('Cannot afford knight activation');
      }
      payCostToBank(state, activePlayer.id, COSTS.knightActivate);
      k.active = true;
      k.activatedThisTurn = true;
      addLog(state, 'log.activateKnight', activePlayer.id);
      break;
    }

    case 'PROMOTE_KNIGHT': {
      if (state.config.mode !== 'CITIES_AND_KNIGHTS' || state.phase !== 'MAIN') {
        throw new Error('Knights only in C&K MAIN');
      }
      const k = state.board.knights[action.knightId];
      if (!k || k.ownerId !== activePlayer.id || k.promotedThisTurn || k.level >= 3) {
        throw new Error('Invalid knight to promote');
      }
      const nextLevel = (k.level + 1) as 2 | 3;
      if (nextLevel === 3 && activePlayer.cityImprovements.politics < 3) {
        throw new Error('Politics level 3 (Fortress) required for Mighty Knight');
      }
      if (!hasKnightSupply(state.board, activePlayer.id, nextLevel)) {
        throw new Error(`No level-${nextLevel} knights left in supply`);
      }
      if (!canAfford(activePlayer, COSTS.knightPromote)) {
        throw new Error('Cannot afford knight promotion');
      }
      payCostToBank(state, activePlayer.id, COSTS.knightPromote);
      k.level = nextLevel;
      k.promotedThisTurn = true;
      addLog(state, 'log.promoteKnight', activePlayer.id, { level: nextLevel });
      break;
    }

    case 'MOVE_KNIGHT': {
      if (state.config.mode !== 'CITIES_AND_KNIGHTS' || state.phase !== 'MAIN') {
        throw new Error('Knights only in C&K MAIN');
      }
      const k = state.board.knights[action.knightId];
      if (!k || k.ownerId !== activePlayer.id || !canKnightPerformAction(k)) {
        throw new Error('Knight cannot act right now');
      }
      const reachable = getReachableKnightVertices(
        state.board,
        activePlayer.id,
        k.vertexId,
        k.level
      );
      if (!reachable.includes(action.targetVertexId)) {
        throw new Error(`Target vertex ${action.targetVertexId} not reachable`);
      }

      const displacedId = state.board.knightByVertex[action.targetVertexId];
      const displacedKnight = displacedId ? state.board.knights[displacedId] : undefined;

      // Move our knight
      delete state.board.knightByVertex[k.vertexId];
      k.vertexId = action.targetVertexId;
      k.active = false;
      k.actedThisTurn = true;
      state.board.knightByVertex[action.targetVertexId] = k.id;

      if (displacedKnight) {
        const escapeVerts = getDisplacedKnightEscapeVertices(
          state.board,
          displacedKnight.ownerId,
          action.targetVertexId
        );
        addLog(state, 'log.displaceKnight', activePlayer.id);
        if (escapeVerts.length === 0) {
          delete state.board.knights[displacedKnight.id];
        } else if (escapeVerts.length === 1) {
          displacedKnight.vertexId = escapeVerts[0];
          state.board.knightByVertex[escapeVerts[0]] = displacedKnight.id;
        } else {
          state.pendingActions.push({
            type: 'DISPLACE_KNIGHT',
            playerId: displacedKnight.ownerId,
            knightId: displacedKnight.id,
            displacedFromVertexId: action.targetVertexId,
            legalVertexIds: escapeVerts,
          });
        }
      } else {
        addLog(state, 'log.moveKnight', activePlayer.id);
      }
      recomputeLongestRoad(state);
      break;
    }

    case 'CHASE_ROBBER': {
      if (state.config.mode !== 'CITIES_AND_KNIGHTS' || state.phase !== 'MAIN') {
        throw new Error('Knights only in C&K MAIN');
      }
      const k = state.board.knights[action.knightId];
      if (!k || k.ownerId !== activePlayer.id || !canKnightChaseRobber(state, k)) {
        throw new Error('Knight cannot chase robber');
      }
      k.active = false;
      k.actedThisTurn = true;
      addLog(state, 'log.chaseRobber', activePlayer.id);
      state.pendingActions.push({
        type: 'MOVE_ROBBER',
        playerId: activePlayer.id,
        source: 'CK_KNIGHT',
        knightId: k.id,
      });
      break;
    }

    case 'TRADE_BANK': {
      if (state.phase !== 'MAIN') throw new Error('Can only trade in MAIN');
      if (action.give === action.receive) throw new Error('Cannot trade same card');
      if (state.config.mode === 'CLASSIC' && (isCommodity(action.give) || isCommodity(action.receive))) {
        throw new Error('Commodities not available in Classic');
      }
      const ratio = getPlayerTradeRatio(state, activePlayer.id, action.give);
      if (action.giveAmount !== ratio) {
        throw new Error(`Expected trade ratio ${ratio}:1 for ${action.give}, got ${action.giveAmount}`);
      }
      if (getPlayerCardCount(activePlayer, action.give) < ratio) {
        throw new Error('Not enough cards for bank trade');
      }
      if (getBankCardCount(state, action.receive) < 1) {
        throw new Error(`Bank has no ${action.receive}`);
      }
      transferPlayerToBank(state, activePlayer.id, action.give, ratio);
      transferBankToPlayer(state, activePlayer.id, action.receive, 1);
      addLog(state, 'log.tradeBank', activePlayer.id, {
        giveAmount: ratio,
        give: action.give,
        receive: action.receive,
      });
      break;
    }

    case 'PROPOSE_TRADE': {
      if (state.phase !== 'MAIN') throw new Error('Can only propose trade in MAIN');
      if (action.toPlayerId === activePlayer.id) throw new Error('Cannot trade with self');
      const giveTotal = Object.values(action.give).reduce((a, b) => a + (b ?? 0), 0);
      const wantTotal = Object.values(action.want).reduce((a, b) => a + (b ?? 0), 0);
      if (giveTotal <= 0 || wantTotal <= 0) throw new Error('Trade must exchange cards on both sides');
      // Forbid trading same card type on both sides
      for (const c of ALL_TRADEABLE_CARDS) {
        if ((action.give[c] ?? 0) > 0 && (action.want[c] ?? 0) > 0) {
          throw new Error('Cannot trade identical card type on both sides');
        }
      }
      if (!canAfford(activePlayer, action.give)) throw new Error('Proposer cannot afford trade');
      const target = getPlayer(state, action.toPlayerId);
      if (!canAfford(target, action.want)) throw new Error('Target cannot afford trade');

      activePlayer.tradesOfferedThisTurn += 1;
      state.pendingActions.push({
        type: 'TRADE_OFFER',
        playerId: target.id,
        offerId: nextEntityId(state, 'tr'),
        fromPlayerId: activePlayer.id,
        toPlayerId: target.id,
        give: action.give,
        want: action.want,
      });
      break;
    }

    case 'PLAY_PROGRESS_CARD': {
      if (state.config.mode !== 'CITIES_AND_KNIGHTS') {
        throw new Error('Progress cards only in C&K');
      }
      executePlayProgressCard(state, action);
      break;
    }

    case 'END_TURN': {
      if (state.phase !== 'MAIN') throw new Error('Can only end turn in MAIN');

      // C&K: If active player holds > 4 progress cards, force discard down to 4 before ending turn!
      if (state.config.mode === 'CITIES_AND_KNIGHTS' && activePlayer.progressCards.length > 4) {
        state.pendingActions.push({
          type: 'DISCARD_PROGRESS_CARD',
          playerId: activePlayer.id,
        });
        break;
      }

      // Reset per-turn flags
      activePlayer.playedClassicDevThisTurn = false;
      activePlayer.tradesOfferedThisTurn = 0;
      activePlayer.rejectedTradeSignatures = [];
      for (const p of state.players) {
        p.tradeMutedThisTurn = false;
      }
      for (const k of Object.values(state.board.knights)) {
        if (k.ownerId === activePlayer.id) {
          k.activatedThisTurn = false;
          k.promotedThisTurn = false;
          k.actedThisTurn = false;
        }
      }
      state.craneDiscountActive = false;
      state.medicineDiscountActive = false;
      state.merchantFleetCard = null;
      state.lastYields = [];

      // Advance to next player
      state.activePlayerIndex = (state.activePlayerIndex + 1) % state.players.length;
      if (state.activePlayerIndex === 0) {
        state.turnNumber += 1;
        recordVpSnapshot(state);
      }
      state.phase = 'PRE_ROLL';

      // Check victory immediately at start of next player's turn (in case they earned VP off-turn, e.g. Defender of Catan!)
      checkActivePlayerVictory(state);
      return state;
    }

    default:
      throw new Error(`Unexpected action ${action.type} when no pending action active`);
  }

  advanceDeferredRollIfReady(state);
  checkActivePlayerVictory(state);
  return state;
}

export { getNonMetropolisCityVertices, isResource };
