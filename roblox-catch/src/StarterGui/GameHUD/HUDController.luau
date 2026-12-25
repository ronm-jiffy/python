local Players = game:GetService("Players")
local ReplicatedStorage = game:GetService("ReplicatedStorage")
local TweenService = game:GetService("TweenService")

local localPlayer = Players.LocalPlayer
local GameState = ReplicatedStorage:WaitForChild("GameState")
local Phase = GameState:WaitForChild("Phase")
local TimeLeft = GameState:WaitForChild("TimeLeft")
local RoundNumber = GameState:WaitForChild("RoundNumber")
local StatusText = GameState:WaitForChild("StatusText")
local PotatoHolderName = GameState:WaitForChild("PotatoHolderName")

local Remotes = ReplicatedStorage:WaitForChild("Remotes")
local CoinPopup = Remotes:WaitForChild("CoinPopup")

local screenGui = script.Parent
local container = screenGui:WaitForChild("TimerContainer")
local phaseLabel = container:WaitForChild("PhaseLabel")
local clockLabel = container:WaitForChild("ClockLabel")
local statusLabel = container:WaitForChild("StatusLabel")
local borderStroke = container:WaitForChild("BorderStroke")
local coinsLabel = screenGui:WaitForChild("CoinsContainer"):WaitForChild("CoinsLabel")

local function formatTime(sec)
	sec = math.max(0, math.floor(sec))
	return string.format("%02d:%02d", math.floor(sec / 60), sec % 60)
end

local function refresh()
	local phase = Phase.Value
	local t = TimeLeft.Value
	local r = RoundNumber.Value
	local isMeHolder = (PotatoHolderName.Value ~= "" and PotatoHolderName.Value == localPlayer.Name)

	clockLabel.Text = formatTime(t)

	if phase == "LOBBY" then
		phaseLabel.Text = "אולם כניסה"
		phaseLabel.TextColor3 = Color3.fromRGB(110, 215, 255)
		clockLabel.TextColor3 = Color3.fromRGB(255, 255, 255)
		borderStroke.Color = Color3.fromRGB(80, 185, 255)
		statusLabel.Text = StatusText.Value
		statusLabel.TextColor3 = Color3.fromRGB(215, 220, 235)
	elseif phase == "ROUND" then
		phaseLabel.Text = "סיבוב " .. tostring(r) .. " / 3"
		if isMeHolder then
			statusLabel.Text = "יש לך את תפוח האדמה! גע במישהו מהר!"
			statusLabel.TextColor3 = Color3.fromRGB(255, 120, 70)
			borderStroke.Color = Color3.fromRGB(255, 60, 40)
		else
			statusLabel.Text = StatusText.Value
			statusLabel.TextColor3 = Color3.fromRGB(215, 220, 235)
			borderStroke.Color = (t <= 10) and Color3.fromRGB(255, 60, 60) or Color3.fromRGB(255, 130, 35)
		end

		if t <= 10 then
			phaseLabel.TextColor3 = Color3.fromRGB(255, 90, 90)
			clockLabel.TextColor3 = Color3.fromRGB(255, 80, 80)
		else
			phaseLabel.TextColor3 = Color3.fromRGB(255, 165, 55)
			clockLabel.TextColor3 = Color3.fromRGB(255, 255, 255)
		end
	elseif phase == "INTER_ROUND" then
		phaseLabel.Text = "הפסקת סיבוב"
		phaseLabel.TextColor3 = Color3.fromRGB(255, 215, 80)
		clockLabel.TextColor3 = Color3.fromRGB(255, 235, 140)
		borderStroke.Color = Color3.fromRGB(255, 200, 50)
		statusLabel.Text = StatusText.Value
		statusLabel.TextColor3 = Color3.fromRGB(255, 225, 150)
	elseif phase == "GAME_OVER" then
		phaseLabel.Text = "סיום משחק"
		phaseLabel.TextColor3 = Color3.fromRGB(110, 235, 140)
		clockLabel.TextColor3 = Color3.fromRGB(150, 255, 175)
		borderStroke.Color = Color3.fromRGB(80, 220, 120)
		statusLabel.Text = StatusText.Value
		statusLabel.TextColor3 = Color3.fromRGB(160, 255, 180)
	end
end

Phase.Changed:Connect(refresh)
TimeLeft.Changed:Connect(refresh)
RoundNumber.Changed:Connect(refresh)
StatusText.Changed:Connect(refresh)
PotatoHolderName.Changed:Connect(refresh)
refresh()

-- Bind Coins display to leaderstats
task.spawn(function()
	local ls = localPlayer:WaitForChild("leaderstats")
	local coins = ls:WaitForChild("Coins")
	local function updateCoins()
		coinsLabel.Text = tostring(coins.Value) .. " מטבעות"
	end
	coins.Changed:Connect(updateCoins)
	updateCoins()
end)

-- Floating Coin Popup (+10 / +40 etc.)
CoinPopup.OnClientEvent:Connect(function(amount, reason)
	local popup = Instance.new("TextLabel")
	popup.AnchorPoint = Vector2.new(0.5, 0.5)
	popup.Position = UDim2.new(0.5, 0, 0.3, 0)
	popup.Size = UDim2.new(0, 280, 0, 44)
	popup.BackgroundTransparency = 1
	popup.Font = Enum.Font.FredokaOne
	popup.TextSize = 30
	popup.TextColor3 = Color3.fromRGB(255, 220, 60)
	popup.TextStrokeColor3 = Color3.fromRGB(30, 20, 10)
	popup.TextStrokeTransparency = 0.2
	popup.Text = "+" .. tostring(amount) .. " מטבעות! " .. (reason or "")
	popup.Parent = screenGui

	local tween = TweenService:Create(
		popup,
		TweenInfo.new(1.4, Enum.EasingStyle.Quad, Enum.EasingDirection.Out),
		{
			Position = UDim2.new(0.5, 0, 0.2, 0),
			TextTransparency = 1,
			TextStrokeTransparency = 1,
		}
	)
	tween:Play()
	tween.Completed:Connect(function()
		popup:Destroy()
	end)
end)
