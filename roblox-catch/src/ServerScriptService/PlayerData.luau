local Players = game:GetService("Players")
local ReplicatedStorage = game:GetService("ReplicatedStorage")

local Remotes = ReplicatedStorage:WaitForChild("Remotes")
local CoinPopup = Remotes:WaitForChild("CoinPopup")

local PlayerData = {}

local function setupPlayer(player)
	if player:FindFirstChild("leaderstats") then return end

	local leaderstats = Instance.new("Folder")
	leaderstats.Name = "leaderstats"

	local coins = Instance.new("IntValue")
	coins.Name = "Coins"
	coins.Value = 0
	coins.Parent = leaderstats

	local luck = Instance.new("IntValue")
	luck.Name = "Luck"
	luck.Value = 0
	luck.Parent = leaderstats

	leaderstats.Parent = player
end

for _, p in ipairs(Players:GetPlayers()) do
	setupPlayer(p)
end
Players.PlayerAdded:Connect(setupPlayer)

function PlayerData.GetCoins(player)
	local ls = player and player:FindFirstChild("leaderstats")
	local c = ls and ls:FindFirstChild("Coins")
	return c and c.Value or 0
end

function PlayerData.AddCoins(player, amount, reason)
	if not player or not player:IsA("Player") then return end
	local ls = player:FindFirstChild("leaderstats")
	local c = ls and ls:FindFirstChild("Coins")
	if c then
		c.Value += amount
		CoinPopup:FireClient(player, amount, reason or "")
	end
end

function PlayerData.SpendCoins(player, amount)
	if not player or not player:IsA("Player") then return false end
	local ls = player:FindFirstChild("leaderstats")
	local c = ls and ls:FindFirstChild("Coins")
	if c and c.Value >= amount then
		c.Value -= amount
		return true
	end
	return false
end

function PlayerData.GetLuck(player)
	if not player or not player:IsA("Player") then return 0 end
	local ls = player:FindFirstChild("leaderstats")
	local l = ls and ls:FindFirstChild("Luck")
	return l and l.Value or 0
end

function PlayerData.AddLuck(player, delta)
	if not player or not player:IsA("Player") then return end
	local ls = player:FindFirstChild("leaderstats")
	local l = ls and ls:FindFirstChild("Luck")
	if l then
		l.Value += (delta or 1)
	end
end

return PlayerData
