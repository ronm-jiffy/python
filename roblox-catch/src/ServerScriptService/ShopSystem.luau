local Players = game:GetService("Players")
local ReplicatedStorage = game:GetService("ReplicatedStorage")
local ServerScriptService = game:GetService("ServerScriptService")

local GameConfig = require(ReplicatedStorage:WaitForChild("GameConfig"))
local PlayerData = require(ServerScriptService:WaitForChild("PlayerData"))
local Remotes = ReplicatedStorage:WaitForChild("Remotes")
local ShopAction = Remotes:WaitForChild("ShopAction")

-- Per-player owned skins & equipped skin
local playerSkins = {} -- [userId] = { owned = { Default = true }, equipped = "Default" }

local function getSkinRecord(player)
	local rec = playerSkins[player.UserId]
	if not rec then
		rec = {
			owned = { Default = true },
			equipped = "Default",
		}
		playerSkins[player.UserId] = rec
	end
	return rec
end

local function findSkinDef(skinId)
	for _, s in ipairs(GameConfig.SKINS) do
		if s.Id == skinId then
			return s
		end
	end
	return nil
end

local function applySkinToCharacter(player, char)
	if not char then return end
	local rec = getSkinRecord(player)
	local def = findSkinDef(rec.equipped)

	-- Clean previous skin glow
	local oldGlow = char:FindFirstChild("SkinAura")
	if oldGlow then oldGlow:Destroy() end

	if not def or def.Id == "Default" then
		return
	end

	-- Remove existing Shirt/Pants so custom skin colors show clearly
	for _, child in ipairs(char:GetChildren()) do
		if child:IsA("Shirt") or child:IsA("Pants") or child:IsA("ShirtGraphic") then
			child:Destroy()
		end
	end

	-- Apply skin colors to BodyColors or parts
	local bc = char:FindFirstChildOfClass("BodyColors")
	if not bc then
		bc = Instance.new("BodyColors")
		bc.Parent = char
	end
	if def.Head then bc.HeadColor3 = def.Head end
	if def.Torso then bc.TorsoColor3 = def.Torso end
	if def.Limbs then
		bc.LeftArmColor3 = def.Limbs
		bc.RightArmColor3 = def.Limbs
		bc.LeftLegColor3 = def.Limbs
		bc.RightLegColor3 = def.Limbs
	end

	-- Subtle neon glow aura on Torso/HRP
	local hrp = char:FindFirstChild("HumanoidRootPart")
	if hrp and def.Accent then
		local aura = Instance.new("PointLight")
		aura.Name = "SkinAura"
		aura.Color = def.Accent
		aura.Brightness = 1.4
		aura.Range = 9
		aura.Parent = hrp
	end
end

local function hookPlayer(player)
	getSkinRecord(player)
	player.CharacterAdded:Connect(function(char)
		task.wait(0.2)
		applySkinToCharacter(player, char)
	end)
	if player.Character then
		applySkinToCharacter(player, player.Character)
	end
end

for _, p in ipairs(Players:GetPlayers()) do
	hookPlayer(p)
end
Players.PlayerAdded:Connect(hookPlayer)
Players.PlayerRemoving:Connect(function(player)
	playerSkins[player.UserId] = nil
end)

local function buildStatePayload(player)
	local rec = getSkinRecord(player)
	return {
		coins = PlayerData.GetCoins(player),
		luck = PlayerData.GetLuck(player),
		owned = rec.owned,
		equipped = rec.equipped,
	}
end

ShopAction.OnServerInvoke = function(player, action, arg)
	local rec = getSkinRecord(player)

	if action == "GetState" then
		return true, "", buildStatePayload(player)

	elseif action == "BuyLuck" then
		local currentLuck = PlayerData.GetLuck(player)
		if currentLuck >= GameConfig.MAX_LUCK_LEVEL then
			return false, "הגעת לרמת המזל המקסימלית!", buildStatePayload(player)
		end
		local cost = GameConfig.LUCK_COSTS[currentLuck + 1] or 100
		if not PlayerData.SpendCoins(player, cost) then
			return false, "אין מספיק מטבעות!", buildStatePayload(player)
		end
		PlayerData.AddLuck(player, 1)
		return true, "המזל שודרג לרמה " .. (currentLuck + 1) .. "!", buildStatePayload(player)

	elseif action == "BuyOrEquipSkin" then
		local def = findSkinDef(arg)
		if not def then
			return false, "סקין לא נמצא", buildStatePayload(player)
		end

		if rec.owned[def.Id] then
			rec.equipped = def.Id
			if def.Id == "Default" then
				-- Reload default appearance on next respawn or immediately if in Lobby
				pcall(function() player:LoadCharacter() end)
			else
				applySkinToCharacter(player, player.Character)
			end
			return true, "נבחר סקין: " .. def.Name, buildStatePayload(player)
		else
			if not PlayerData.SpendCoins(player, def.Price) then
				return false, "אין מספיק מטבעות!", buildStatePayload(player)
			end
			rec.owned[def.Id] = true
			rec.equipped = def.Id
			applySkinToCharacter(player, player.Character)
			return true, "קנית ובחרת: " .. def.Name .. "!", buildStatePayload(player)
		end
	end

	return false, "פעולה לא תקינה", buildStatePayload(player)
end
