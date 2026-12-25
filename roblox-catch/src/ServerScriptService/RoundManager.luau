local Debris = game:GetService("Debris")
local Players = game:GetService("Players")
local ReplicatedStorage = game:GetService("ReplicatedStorage")
local Workspace = game:GetService("Workspace")

local GameConfig = require(ReplicatedStorage:WaitForChild("GameConfig"))
local GameState = ReplicatedStorage:WaitForChild("GameState")

local Phase = GameState:WaitForChild("Phase")
local TimeLeft = GameState:WaitForChild("TimeLeft")
local RoundNumber = GameState:WaitForChild("RoundNumber")
local StatusText = GameState:WaitForChild("StatusText")
local PotatoHolderName = GameState:WaitForChild("PotatoHolderName")

local PlayerData = require(script.Parent:WaitForChild("PlayerData"))
local PotatoSystem = require(script.Parent:WaitForChild("PotatoSystem"))
local BotSystem = require(script.Parent:WaitForChild("BotSystem"))
local MapManager = require(script.Parent:WaitForChild("MapManager"))
local VoteManager = require(script.Parent:WaitForChild("VoteManager"))
local ReadyManager = require(script.Parent:WaitForChild("ReadyManager"))
local PlaySound = ReplicatedStorage:WaitForChild("Remotes"):WaitForChild("PlaySound")

local lobbySpawn = Workspace:WaitForChild("Map"):WaitForChild("Lobby"):WaitForChild("LobbySpawn")

-- Initialize Classic map on server start
MapManager.LoadMap("Classic")

local function teleportCharacter(character, targetCFrame)
	if not character then return end
	local hrp = character:FindFirstChild("HumanoidRootPart")
	local humanoid = character:FindFirstChildOfClass("Humanoid")
	if not hrp or not humanoid or humanoid.Health <= 0 then return end
	hrp.AssemblyLinearVelocity = Vector3.zero
	hrp.AssemblyAngularVelocity = Vector3.zero
	character:PivotTo(targetCFrame + Vector3.new(0, 3.5, 0))
end

local function returnToLobby(char)
	local player = Players:GetPlayerFromCharacter(char)
	if player and player.Character then
		teleportCharacter(player.Character, lobbySpawn.CFrame)
	elseif char and char.Parent then
		char:Destroy()
	end
end

local function getDisplayName(char)
	local p = Players:GetPlayerFromCharacter(char)
	return p and p.DisplayName or (char and char.Name or "שחקן")
end

local function runCountdown(seconds, onTick)
	for t = seconds, 0, -1 do
		TimeLeft.Value = t
		if onTick and onTick(t) == false then
			return false
		end
		if t > 0 then
			task.wait(1)
		end
	end
	return true
end

local function waitForPlayers()
	while true do
		for _, p in ipairs(Players:GetPlayers()) do
			if p.Character and p.Character:FindFirstChild("HumanoidRootPart") then
				return
			end
		end
		Phase.Value = "LOBBY"
		RoundNumber.Value = 0
		TimeLeft.Value = GameConfig.LOBBY_WAIT_TIME
		PotatoHolderName.Value = ""
		StatusText.Value = "ממתין לשחקנים באולם הכניסה..."
		task.wait(0.5)
	end
end

task.spawn(function()
	while true do
		waitForPlayers()
		PotatoSystem.ClearPotato()
		BotSystem.ClearAllBots()

		-- 1. LOBBY PHASE: 15s Map Voting -> Live Arena Swap outside the window -> 5s Preview!
		Phase.Value = "LOBBY"
		RoundNumber.Value = 0
		PotatoHolderName.Value = ""
		StatusText.Value = "הצביעו למפה הבאה או קנו בחנות!"

		VoteManager.StartVoting()
		ReadyManager.StartLobby()
		local voteClosed = false
		local readyTriggered = false
		local previewTime = math.max(3, GameConfig.LOBBY_WAIT_TIME - (GameConfig.VOTE_DURATION or 15))

		local t = GameConfig.LOBBY_WAIT_TIME
		while t >= 0 do
			TimeLeft.Value = t
			if #Players:GetPlayers() == 0 then
				if not voteClosed then
					voteClosed = true
					VoteManager.FinishVoting()
				end
				break
			end

			-- If ALL real players clicked READY, jump straight to 3 seconds!
			if not readyTriggered and ReadyManager.AreAllPlayersReady() then
				readyTriggered = true
				ReadyManager.StopLobby()
				if not voteClosed then
					voteClosed = true
					local winnerId = VoteManager.FinishVoting()
					local mapDef = MapManager.LoadMap(winnerId)
					StatusText.Value = "כולם מוכנים! " .. mapDef.Name .. " — מתחילים בעוד 3..."
				else
					StatusText.Value = "כולם מוכנים! מתחילים מיד..."
				end
				if t > 3 then
					t = 3
					TimeLeft.Value = t
				end
			end

			-- Normal vote close at previewTime (5s left) if not already closed by READY
			if not voteClosed and t <= previewTime then
				voteClosed = true
				local winnerId = VoteManager.FinishVoting()
				local mapDef = MapManager.LoadMap(winnerId)
				StatusText.Value = "המפה שנבחרה: " .. mapDef.Name .. "! מציצים מהחלון..."
			end

			if t == 0 then
				break
			end

			-- Check every 0.2s (5 steps per second) so clicking READY feels instant!
			local jumped = false
			for _ = 1, 5 do
				task.wait(0.2)
				if #Players:GetPlayers() == 0 then
					break
				end
				if not readyTriggered and ReadyManager.AreAllPlayersReady() then
					jumped = true
					break
				end
			end
			if not jumped then
				t -= 1
			end
		end

		ReadyManager.StopLobby()
		if not voteClosed then
			local winnerId = VoteManager.FinishVoting()
			MapManager.LoadMap(winnerId)
		end

		if #Players:GetPlayers() == 0 then
			continue
		end

		-- Gather up to 4 real players
		local aliveContestants = {}
		local contestantSpawnMap = {}
		MapManager.ClearContestantSpawns()

		for _, player in ipairs(Players:GetPlayers()) do
			if #aliveContestants < GameConfig.MAX_PLAYERS_PER_MATCH then
				if player.Character and player.Character:FindFirstChild("HumanoidRootPart") then
					table.insert(aliveContestants, player.Character)
				end
			end
		end

		if #aliveContestants == 0 then
			continue
		end

		-- Teleport real players to current map's Arena Spawns
		local spawns = MapManager.GetArenaSpawns()
		for i, char in ipairs(aliveContestants) do
			local spawnPad = spawns[((i - 1) % #spawns) + 1]
			contestantSpawnMap[char] = spawnPad
			MapManager.SetContestantSpawn(char, spawnPad)
			teleportCharacter(char, spawnPad.CFrame)
		end

		-- Fill remaining slots up to 4 with AI Bots
		local botsNeeded = GameConfig.MAX_PLAYERS_PER_MATCH - #aliveContestants
		if botsNeeded > 0 then
			local botSpawns = {}
			for i = #aliveContestants + 1, GameConfig.MAX_PLAYERS_PER_MATCH do
				table.insert(botSpawns, spawns[((i - 1) % #spawns) + 1])
			end
			local spawnedBots = BotSystem.SpawnBots(botsNeeded, botSpawns, function()
				return aliveContestants
			end)
			for idx, bot in ipairs(spawnedBots) do
				contestantSpawnMap[bot] = botSpawns[idx]
				MapManager.SetContestantSpawn(bot, botSpawns[idx])
				table.insert(aliveContestants, bot)
			end
		end

		local roundDuration = MapManager.GetCurrentRoundDuration()

		-- 2. RUN 3 ROUNDS (Morning -> Evening -> Night with flashing lights!)
		for roundNum = 1, GameConfig.TOTAL_ROUNDS do
			for i = #aliveContestants, 1, -1 do
				local c = aliveContestants[i]
				if not c or not c.Parent or not c:FindFirstChild("HumanoidRootPart") then
					table.remove(aliveContestants, i)
				end
			end

			if #aliveContestants <= 1 then
				break
			end

			-- Teleport remaining contestants to their assigned Arena Spawn Pads
			for i, char in ipairs(aliveContestants) do
				local pad = contestantSpawnMap[char] or spawns[((i - 1) % #spawns) + 1]
				teleportCharacter(char, pad.CFrame)
			end

			Phase.Value = "ROUND"
			RoundNumber.Value = roundNum
			PotatoSystem.SetActiveContestants(aliveContestants)

			local starter = PotatoSystem.PickWeightedHolder(aliveContestants)
			if starter then
				PotatoSystem.AssignPotato(starter, false)
			end

			runCountdown(roundDuration, function(t)
				if #Players:GetPlayers() == 0 then
					return false
				end
				local holder = PotatoSystem.GetHolder()
				if not holder or not holder.Parent then
					local nextHolder = PotatoSystem.PickWeightedHolder(aliveContestants)
					if nextHolder then
						PotatoSystem.AssignPotato(nextHolder, false)
					end
				end
				local urgentSec = GameConfig.URGENT_THRESHOLD or 5
				PotatoSystem.SetUrgent(t <= urgentSec)
				if t >= 1 and t <= urgentSec then
					PlaySound:FireAllClients("Tick", t)
				end
				return true
			end)

			if #Players:GetPlayers() == 0 then
				break
			end

			-- EXPLOSION! Eliminate holder, award placement coins, return eliminated to Lobby
			local eliminated = PotatoSystem.ExplodeHolder()
			if eliminated then
				local rank = math.clamp(#aliveContestants, 1, 4)
				local reward = GameConfig.PLACEMENT_REWARDS[rank] or 10
				local elimPlayer = Players:GetPlayerFromCharacter(eliminated)
				local elimName = getDisplayName(eliminated)

				for i, c in ipairs(aliveContestants) do
					if c == eliminated then
						table.remove(aliveContestants, i)
						break
					end
				end

				if elimPlayer then
					PlayerData.AddCoins(elimPlayer, reward, "מקום " .. rank .. "!")
				end

				StatusText.Value = elimName .. " התפוצץ! (+" .. reward .. " מטבעות)"
				task.wait(0.8)
				returnToLobby(eliminated)
			end

			if #aliveContestants <= 1 then
				break
			end

			if roundNum < GameConfig.TOTAL_ROUNDS then
				for i, char in ipairs(aliveContestants) do
					local pad = contestantSpawnMap[char] or spawns[((i - 1) % #spawns) + 1]
					teleportCharacter(char, pad.CFrame)
				end

				Phase.Value = "INTER_ROUND"
				runCountdown(GameConfig.BETWEEN_ROUND_DELAY)
			end
		end

		-- 3. GAME OVER
		PotatoSystem.ClearPotato()
		Phase.Value = "GAME_OVER"

		if #aliveContestants == 1 then
			local winnerChar = aliveContestants[1]
			local winnerPlayer = Players:GetPlayerFromCharacter(winnerChar)
			local winnerName = getDisplayName(winnerChar)
			local firstReward = GameConfig.PLACEMENT_REWARDS[1] or 40

			if winnerPlayer then
				PlayerData.AddCoins(winnerPlayer, firstReward, "ניצחון! מקום 1!")
			end
			StatusText.Value = winnerName .. " ניצח את המשחק! (+40 מטבעות)"
		else
			StatusText.Value = "המשחק הסתיים! חוזרים לאולם הכניסה"
		end

		for _, char in ipairs(aliveContestants) do
			returnToLobby(char)
		end
		BotSystem.ClearAllBots()

		runCountdown(GameConfig.RESULTS_DISPLAY_TIME)
	end
end)
