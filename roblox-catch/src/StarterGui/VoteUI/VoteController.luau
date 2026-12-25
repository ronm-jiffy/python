local ReplicatedStorage = game:GetService("ReplicatedStorage")

local GameConfig = require(ReplicatedStorage:WaitForChild("GameConfig"))
local Remotes = ReplicatedStorage:WaitForChild("Remotes")
local CastVote = Remotes:WaitForChild("CastVote")
local VoteUpdate = Remotes:WaitForChild("VoteUpdate")

local panel = script.Parent:WaitForChild("VotePanel")
local cardsHolder = panel:WaitForChild("Cards")

local myVote = nil
local cardRefs = {} -- [mapId] = { stroke, countLbl }

for _, mapDef in ipairs(GameConfig.MAPS) do
	local btn = Instance.new("TextButton")
	btn.Name = "MapCard_" .. mapDef.Id
	btn.BackgroundColor3 = Color3.fromRGB(32, 38, 52)
	btn.Text = ""
	btn.AutoButtonColor = true
	btn.Parent = cardsHolder

	local cCorner = Instance.new("UICorner")
	cCorner.CornerRadius = UDim.new(0, 10)
	cCorner.Parent = btn

	local cStroke = Instance.new("UIStroke")
	cStroke.Color = mapDef.AccentColor
	cStroke.Thickness = 2
	cStroke.Transparency = 0.45
	cStroke.Parent = btn

	local bar = Instance.new("Frame")
	bar.Size = UDim2.new(1, 0, 0, 6)
	bar.BackgroundColor3 = mapDef.AccentColor
	bar.BorderSizePixel = 0
	bar.Parent = btn

	local nameLbl = Instance.new("TextLabel")
	nameLbl.Position = UDim2.new(0, 4, 0, 10)
	nameLbl.Size = UDim2.new(1, -8, 0, 32)
	nameLbl.BackgroundTransparency = 1
	nameLbl.Font = Enum.Font.GothamBold
	nameLbl.TextSize = 13
	nameLbl.TextWrapped = true
	nameLbl.TextColor3 = Color3.fromRGB(245, 248, 255)
	nameLbl.Text = mapDef.Name
	nameLbl.Parent = btn

	local subLbl = Instance.new("TextLabel")
	subLbl.Position = UDim2.new(0, 4, 0, 42)
	subLbl.Size = UDim2.new(1, -8, 0, 32)
	subLbl.BackgroundTransparency = 1
	subLbl.Font = Enum.Font.Gotham
	subLbl.TextSize = 10
	subLbl.TextWrapped = true
	subLbl.TextColor3 = Color3.fromRGB(185, 195, 215)
	subLbl.Text = mapDef.Subtitle
	subLbl.Parent = btn

	local countLbl = Instance.new("TextLabel")
	countLbl.Position = UDim2.new(0, 4, 1, -24)
	countLbl.Size = UDim2.new(1, -8, 0, 20)
	countLbl.BackgroundTransparency = 1
	countLbl.Font = Enum.Font.GothamBold
	countLbl.TextSize = 12
	countLbl.TextColor3 = Color3.fromRGB(255, 220, 90)
	countLbl.Text = "0 קולות"
	countLbl.Parent = btn

	cardRefs[mapDef.Id] = { stroke = cStroke, countLbl = countLbl, btn = btn }

	btn.MouseButton1Click:Connect(function()
		myVote = mapDef.Id
		CastVote:FireServer(mapDef.Id)
		for id, ref in pairs(cardRefs) do
			if id == myVote then
				ref.stroke.Thickness = 3.5
				ref.stroke.Transparency = 0
				ref.btn.BackgroundColor3 = Color3.fromRGB(48, 60, 82)
			else
				ref.stroke.Thickness = 2
				ref.stroke.Transparency = 0.55
				ref.btn.BackgroundColor3 = Color3.fromRGB(32, 38, 52)
			end
		end
	end)
end

VoteUpdate.OnClientEvent:Connect(function(payload)
	if not payload then return end
	panel.Visible = (payload.isOpen == true)
	if not payload.isOpen then
		myVote = nil
		for _, ref in pairs(cardRefs) do
			ref.stroke.Thickness = 2
			ref.stroke.Transparency = 0.45
			ref.btn.BackgroundColor3 = Color3.fromRGB(32, 38, 52)
		end
	end
	if payload.counts then
		for id, count in pairs(payload.counts) do
			local ref = cardRefs[id]
			if ref then
				ref.countLbl.Text = tostring(count) .. " קולות"
			end
		end
	end
end)
