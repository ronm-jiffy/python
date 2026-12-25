local Players = game:GetService("Players")
local ReplicatedStorage = game:GetService("ReplicatedStorage")

local Remotes = ReplicatedStorage:WaitForChild("Remotes")
local ReadyToggle = Remotes:WaitForChild("ReadyToggle")
local ReadyUpdate = Remotes:WaitForChild("ReadyUpdate")

local ReadyManager = {}

local isAccepting = false
local readySet = {} -- [userId] = true

local function getCounts()
	local total = 0
	local ready = 0
	for _, p in ipairs(Players:GetPlayers()) do
		total += 1
		if readySet[p.UserId] then
			ready += 1
		end
	end
	return ready, total
end

local function broadcast()
	local readyCount, totalCount = getCounts()
	local allReady = (totalCount > 0 and readyCount == totalCount)
	for _, p in ipairs(Players:GetPlayers()) do
		ReadyUpdate:FireClient(p, {
			isOpen = isAccepting,
			readyCount = readyCount,
			totalCount = totalCount,
			isMeReady = (readySet[p.UserId] == true),
			allReady = allReady,
		})
	end
end

ReadyToggle.OnServerEvent:Connect(function(player, mode)
	if mode == "Sync" then
		broadcast()
		return
	end
	if not isAccepting then return end
	if not player or not player:IsA("Player") then return end
	if readySet[player.UserId] then
		readySet[player.UserId] = nil
	else
		readySet[player.UserId] = true
	end
	broadcast()
end)

Players.PlayerAdded:Connect(function(player)
	task.defer(function()
		broadcast()
	end)
end)

Players.PlayerRemoving:Connect(function(player)
	readySet[player.UserId] = nil
	task.defer(function()
		broadcast()
	end)
end)

function ReadyManager.StartLobby()
	table.clear(readySet)
	isAccepting = true
	broadcast()
end

function ReadyManager.StopLobby()
	isAccepting = false
	table.clear(readySet)
	broadcast()
end

function ReadyManager.AreAllPlayersReady()
	if not isAccepting then return false end
	local readyCount, totalCount = getCounts()
	return totalCount > 0 and readyCount == totalCount
end

return ReadyManager
