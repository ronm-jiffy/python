local Players = game:GetService("Players")
local ReplicatedStorage = game:GetService("ReplicatedStorage")

local GameConfig = require(ReplicatedStorage:WaitForChild("GameConfig"))
local Remotes = ReplicatedStorage:WaitForChild("Remotes")
local CastVote = Remotes:WaitForChild("CastVote")
local VoteUpdate = Remotes:WaitForChild("VoteUpdate")

local VoteManager = {}

local isOpen = false
local playerVotes = {} -- [userId] = mapId

local function isValidMap(mapId)
	for _, m in ipairs(GameConfig.MAPS) do
		if m.Id == mapId then return true end
	end
	return false
end

local function computeCounts()
	local counts = {}
	for _, m in ipairs(GameConfig.MAPS) do
		counts[m.Id] = 0
	end
	for userId, mapId in pairs(playerVotes) do
		-- Only count real players still in the server
		if Players:GetPlayerByUserId(userId) and counts[mapId] ~= nil then
			counts[mapId] += 1
		end
	end
	return counts
end

local function broadcast(winnerId)
	VoteUpdate:FireAllClients({
		isOpen = isOpen,
		counts = computeCounts(),
		winnerId = winnerId,
	})
end

CastVote.OnServerEvent:Connect(function(player, mapId)
	if not isOpen then return end
	if not player or not player:IsA("Player") then return end
	if typeof(mapId) ~= "string" or not isValidMap(mapId) then return end

	playerVotes[player.UserId] = mapId
	broadcast(nil)
end)

Players.PlayerAdded:Connect(function(player)
	task.defer(function()
		VoteUpdate:FireClient(player, {
			isOpen = isOpen,
			counts = computeCounts(),
			winnerId = nil,
		})
	end)
end)

Players.PlayerRemoving:Connect(function(player)
	if playerVotes[player.UserId] then
		playerVotes[player.UserId] = nil
		if isOpen then broadcast(nil) end
	end
end)

function VoteManager.StartVoting()
	table.clear(playerVotes)
	isOpen = true
	broadcast(nil)
end

function VoteManager.FinishVoting()
	isOpen = false
	local counts = computeCounts()

	local bestCount = -1
	local topMaps = {}
	for _, m in ipairs(GameConfig.MAPS) do
		local c = counts[m.Id] or 0
		if c > bestCount then
			bestCount = c
			topMaps = { m.Id }
		elseif c == bestCount then
			table.insert(topMaps, m.Id)
		end
	end

	local winnerId = topMaps[math.random(1, #topMaps)] or "Classic"
	broadcast(winnerId)
	return winnerId
end

return VoteManager
