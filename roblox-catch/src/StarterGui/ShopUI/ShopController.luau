local Players = game:GetService("Players")
local ReplicatedStorage = game:GetService("ReplicatedStorage")
local Workspace = game:GetService("Workspace")

local localPlayer = Players.LocalPlayer
local GameConfig = require(ReplicatedStorage:WaitForChild("GameConfig"))
local GameState = ReplicatedStorage:WaitForChild("GameState")
local Phase = GameState:WaitForChild("Phase")
local Remotes = ReplicatedStorage:WaitForChild("Remotes")
local ShopAction = Remotes:WaitForChild("ShopAction")

local gui = script.Parent
local openBtn = gui:WaitForChild("OpenShopButton")
local modal = gui:WaitForChild("ShopModal")
local closeBtn = modal:WaitForChild("CloseButton")
local msgLbl = modal:WaitForChild("FeedbackLabel")
local luckCard = modal:WaitForChild("LuckCard")
local luckInfo = luckCard:WaitForChild("LuckInfo")
local buyLuckBtn = luckCard:WaitForChild("BuyLuckButton")
local skinsList = modal:WaitForChild("SkinsList")

local skinButtons = {}

local function renderState(state)
	if not state then return end
	local luck = state.luck or 0
	local maxLuck = GameConfig.MAX_LUCK_LEVEL or 5
	luckInfo.Text = "מזל (Luck): רמה " .. luck .. " / " .. maxLuck .. "\nמקטין את הסיכוי לקבל את תפוח האדמה בתחילת סיבוב"

	if luck >= maxLuck then
		buyLuckBtn.Text = "מקסימום!"
		buyLuckBtn.BackgroundColor3 = Color3.fromRGB(90, 100, 115)
	else
		local cost = GameConfig.LUCK_COSTS[luck + 1] or 100
		buyLuckBtn.Text = "שדרג (" .. cost .. ")"
		buyLuckBtn.BackgroundColor3 = (state.coins >= cost)
			and Color3.fromRGB(255, 180, 40)
			or Color3.fromRGB(115, 95, 75)
	end

	for _, skinDef in ipairs(GameConfig.SKINS) do
		local btn = skinButtons[skinDef.Id]
		if btn then
			local isOwned = state.owned and state.owned[skinDef.Id]
			local isEquipped = (state.equipped == skinDef.Id)
			if isEquipped then
				btn.Text = "נבחר ✓"
				btn.BackgroundColor3 = Color3.fromRGB(65, 195, 115)
			elseif isOwned then
				btn.Text = "בחר"
				btn.BackgroundColor3 = Color3.fromRGB(70, 145, 225)
			else
				btn.Text = "קנה (" .. skinDef.Price .. ")"
				btn.BackgroundColor3 = (state.coins >= skinDef.Price)
					and Color3.fromRGB(255, 175, 40)
					or Color3.fromRGB(110, 95, 80)
			end
		end
	end
end

-- Build skin cards once
for _, skinDef in ipairs(GameConfig.SKINS) do
	local card = Instance.new("Frame")
	card.Name = "Skin_" .. skinDef.Id
	card.BackgroundColor3 = Color3.fromRGB(34, 40, 56)
	card.Parent = skinsList

	local cCorner = Instance.new("UICorner")
	cCorner.CornerRadius = UDim.new(0, 10)
	cCorner.Parent = card

	local swatch = Instance.new("Frame")
	swatch.Position = UDim2.new(0, 8, 0, 8)
	swatch.Size = UDim2.new(0, 26, 0, 26)
	swatch.BackgroundColor3 = skinDef.PreviewColor
	swatch.Parent = card
	local swCorner = Instance.new("UICorner")
	swCorner.CornerRadius = UDim.new(1, 0)
	swCorner.Parent = swatch

	local nameLbl = Instance.new("TextLabel")
	nameLbl.Position = UDim2.new(0, 40, 0, 6)
	nameLbl.Size = UDim2.new(1, -46, 0, 30)
	nameLbl.BackgroundTransparency = 1
	nameLbl.Font = Enum.Font.GothamBold
	nameLbl.TextSize = 14
	nameLbl.TextColor3 = Color3.fromRGB(245, 245, 250)
	nameLbl.TextXAlignment = Enum.TextXAlignment.Left
	nameLbl.Text = skinDef.Name
	nameLbl.Parent = card

	local actBtn = Instance.new("TextButton")
	actBtn.Position = UDim2.new(0, 8, 1, -36)
	actBtn.Size = UDim2.new(1, -16, 0, 28)
	actBtn.BackgroundColor3 = Color3.fromRGB(255, 175, 40)
	actBtn.TextColor3 = Color3.fromRGB(255, 255, 255)
	actBtn.Font = Enum.Font.GothamBold
	actBtn.TextSize = 15
	actBtn.Text = "..."
	actBtn.Parent = card
	local abCorner = Instance.new("UICorner")
	abCorner.CornerRadius = UDim.new(0, 8)
	abCorner.Parent = actBtn

	skinButtons[skinDef.Id] = actBtn

	actBtn.MouseButton1Click:Connect(function()
		local ok, msg, state = ShopAction:InvokeServer("BuyOrEquipSkin", skinDef.Id)
		msgLbl.Text = msg or ""
		msgLbl.TextColor3 = ok and Color3.fromRGB(115, 240, 150) or Color3.fromRGB(255, 110, 110)
		renderState(state)
	end)
end

local function openShop()
	modal.Visible = true
	local _, _, state = ShopAction:InvokeServer("GetState")
	renderState(state)
end

openBtn.MouseButton1Click:Connect(function()
	if modal.Visible then
		modal.Visible = false
	else
		openShop()
	end
end)

closeBtn.MouseButton1Click:Connect(function()
	modal.Visible = false
end)

buyLuckBtn.MouseButton1Click:Connect(function()
	local ok, msg, state = ShopAction:InvokeServer("BuyLuck")
	msgLbl.Text = msg or ""
	msgLbl.TextColor3 = ok and Color3.fromRGB(115, 240, 150) or Color3.fromRGB(255, 110, 110)
	renderState(state)
end)

-- Also open shop when triggering the Lobby ShopCounter ProximityPrompt
task.spawn(function()
	local map = Workspace:WaitForChild("Map")
	local lobby = map:WaitForChild("Lobby")
	local booth = lobby:WaitForChild("ShopBooth")
	local counter = booth:WaitForChild("ShopCounter")
	local prompt = counter:WaitForChild("ShopPrompt")
	prompt.Triggered:Connect(function(triggerPlayer)
		if triggerPlayer == localPlayer then
			openShop()
		end
	end)
end)

-- Show Shop button whenever player is in Lobby (or eliminated back to Lobby)
local function checkLobbyVisibility()
	local char = localPlayer.Character
	local hrp = char and char:FindFirstChild("HumanoidRootPart")
	local inLobby = (Phase.Value == "LOBBY" or Phase.Value == "GAME_OVER") or (hrp and hrp.Position.Z < -33)
	openBtn.Visible = inLobby
	if not inLobby and modal.Visible then
		modal.Visible = false
	end
end

Phase.Changed:Connect(checkLobbyVisibility)
task.spawn(function()
	while true do
		checkLobbyVisibility()
		task.wait(0.5)
	end
end)

-- Pre-populate shop state on join
task.spawn(function()
	local _, _, state = ShopAction:InvokeServer('GetState')
	renderState(state)
end)
