local Players = game:GetService("Players")
local RunService = game:GetService("RunService")
local ReplicatedStorage = game:GetService("ReplicatedStorage")
local Debris = game:GetService("Debris")

local GameConfig = require(ReplicatedStorage:WaitForChild("GameConfig"))
local GameState = ReplicatedStorage:WaitForChild("GameState")
local PotatoHolderName = GameState:WaitForChild("PotatoHolderName")
local StatusText = GameState:WaitForChild("StatusText")

local PlayerData = require(script.Parent:WaitForChild("PlayerData"))
local PlaySound = ReplicatedStorage:WaitForChild("Remotes"):WaitForChild("PlaySound")

local PotatoSystem = {}

local currentHolder = nil      -- Character Model currently holding the potato
local activeContestants = {}   -- Array of alive Character Models in the current round
local lastPasser = nil         -- Character Model that most recently passed the potato
local lastPassTime = 0         -- os.clock() when last pass happened
local lastGlobalPassTime = 0   -- Tiny debounce to prevent same-frame multi-hits
local touchConn = nil
local proximityConn = nil

local POTATO_PART_NAME = "HotPotatoVisual"
local HIGHLIGHT_NAME = "HotPotatoHighlight"
local BILLBOARD_NAME = "HotPotatoTag"

local function isCharacterAlive(char)
	if not char or not char.Parent then return false end
	local hum = char:FindFirstChildOfClass("Humanoid")
	local hrp = char:FindFirstChild("HumanoidRootPart")
	return hum ~= nil and hum.Health > 0 and hrp ~= nil
end

local function isContestant(char)
	for _, c in ipairs(activeContestants) do
		if c == char then
			return true
		end
	end
	return false
end

local function getDisplayName(char)
	local p = Players:GetPlayerFromCharacter(char)
	return p and p.DisplayName or char.Name
end

local function setWalkSpeed(char, speed)
	if not char then return end
	local hum = char:FindFirstChildOfClass("Humanoid")
	if hum then
		hum.WalkSpeed = speed
	end
end

local function getHolderSpeed()
	local othersCount = math.max(1, #activeContestants - 1)
	local speedTable = GameConfig.HOLDER_SPEED_BY_OTHERS
	if speedTable and speedTable[othersCount] then
		return speedTable[othersCount]
	end
	return GameConfig.BASE_WALK_SPEED + 1
end

local function detachVisuals(char)
	if not char then return end
	setWalkSpeed(char, GameConfig.BASE_WALK_SPEED)

	local p = char:FindFirstChild(POTATO_PART_NAME)
	if p then p:Destroy() end
	local h = char:FindFirstChild(HIGHLIGHT_NAME)
	if h then h:Destroy() end
	local head = char:FindFirstChild("Head")
	if head then
		local b = head:FindFirstChild(BILLBOARD_NAME)
		if b then b:Destroy() end
	end
end

local function attachVisuals(char)
	if not isCharacterAlive(char) then return end
	detachVisuals(char)

	-- Apply scaled speed boost to the potato holder
	setWalkSpeed(char, getHolderSpeed())

	local attachTarget = char:FindFirstChild("RightHand")
		or char:FindFirstChild("Right Arm")
		or char:FindFirstChild("HumanoidRootPart")

	local potato = Instance.new("Part")
	potato.Name = POTATO_PART_NAME
	potato.Shape = Enum.PartType.Ball
	potato.Size = Vector3.new(1.5, 1.15, 1.25)
	potato.Color = Color3.fromRGB(235, 115, 30)
	potato.Material = Enum.Material.Neon
	potato.CanCollide = false
	potato.Massless = true
	potato.CastShadow = false

	if attachTarget.Name == "HumanoidRootPart" then
		potato.CFrame = attachTarget.CFrame * CFrame.new(1.2, 0.2, -1.2)
	else
		potato.CFrame = attachTarget.CFrame * CFrame.new(0, -0.5, -0.4)
	end

	local weld = Instance.new("WeldConstraint")
	weld.Part0 = attachTarget
	weld.Part1 = potato
	weld.Parent = potato

	local light = Instance.new("PointLight")
	light.Name = "PotatoLight"
	light.Color = Color3.fromRGB(255, 110, 20)
	light.Brightness = 2.5
	light.Range = 14
	light.Parent = potato

	local fire = Instance.new("Fire")
	fire.Name = "PotatoFire"
	fire.Color = Color3.fromRGB(255, 130, 20)
	fire.SecondaryColor = Color3.fromRGB(255, 40, 10)
	fire.Size = 2.2
	fire.Heat = 6
	fire.Parent = potato

	potato.Parent = char

	local hl = Instance.new("Highlight")
	hl.Name = HIGHLIGHT_NAME
	hl.FillColor = Color3.fromRGB(255, 75, 20)
	hl.FillTransparency = 0.55
	hl.OutlineColor = Color3.fromRGB(255, 195, 50)
	hl.OutlineTransparency = 0
	hl.DepthMode = Enum.HighlightDepthMode.Occluded
	hl.Parent = char

	local head = char:FindFirstChild("Head")
	if head then
		local bb = Instance.new("BillboardGui")
		bb.Name = BILLBOARD_NAME
		bb.Size = UDim2.new(0, 140, 0, 34)
		bb.StudsOffset = Vector3.new(0, 2.6, 0)
		bb.AlwaysOnTop = false
		bb.MaxDistance = 75
		bb.Parent = head

		local lbl = Instance.new("TextLabel")
		lbl.Size = UDim2.fromScale(1, 1)
		lbl.BackgroundColor3 = Color3.fromRGB(220, 45, 20)
		lbl.BackgroundTransparency = 0.15
		lbl.TextColor3 = Color3.fromRGB(255, 255, 255)
		lbl.Font = Enum.Font.FredokaOne
		lbl.TextScaled = true
		lbl.Text = "HOT POTATO!"
		lbl.Parent = bb

		local c = Instance.new("UICorner")
		c.CornerRadius = UDim.new(0, 8)
		c.Parent = lbl
	end
end

local function disconnectListeners()
	if touchConn then
		touchConn:Disconnect()
		touchConn = nil
	end
	if proximityConn then
		proximityConn:Disconnect()
		proximityConn = nil
	end
end

function PotatoSystem.SetActiveContestants(list)
	activeContestants = list or {}
	-- Ensure non-holders are at base walk speed
	for _, c in ipairs(activeContestants) do
		if c ~= currentHolder then
			setWalkSpeed(c, GameConfig.BASE_WALK_SPEED)
		end
	end
end

function PotatoSystem.CanPassTo(targetChar)
	if not currentHolder or not targetChar or targetChar == currentHolder then return false end
	if targetChar == lastPasser and (os.clock() - lastPassTime) < GameConfig.PASS_COOLDOWN_SAME_PLAYER then
		return false
	end
	return true
end

function PotatoSystem.RefreshHolderSpeed()
	if currentHolder and isCharacterAlive(currentHolder) then
		setWalkSpeed(currentHolder, getHolderSpeed())
	end
end

function PotatoSystem.GetHolder()
	return currentHolder
end

function PotatoSystem.ClearPotato()
	disconnectListeners()
	if currentHolder then
		detachVisuals(currentHolder)
		currentHolder = nil
	end
	lastPasser = nil
	lastPassTime = 0
	PotatoHolderName.Value = ""
end

local function tryPassTo(targetChar)
	if not currentHolder then return end
	if not targetChar or targetChar == currentHolder then return end
	if not isContestant(targetChar) then return end
	if not isCharacterAlive(targetChar) then return end

	local now = os.clock()
	if (now - lastGlobalPassTime) < 0.15 then return end

	-- 2-second cooldown specifically against passing back to the player who just passed it to you!
	if targetChar == lastPasser and (now - lastPassTime) < GameConfig.PASS_COOLDOWN_SAME_PLAYER then
		return
	end

	local previousHolder = currentHolder
	lastPasser = previousHolder
	lastPassTime = now
	lastGlobalPassTime = now

	-- Transfer potato (no coins awarded on pass; coins are awarded by placement on elimination)
	PlaySound:FireAllClients("Pass")
	PotatoSystem.AssignPotato(targetChar, true)
end

function PotatoSystem.AssignPotato(char, isPass)
	if not isCharacterAlive(char) then return end

	disconnectListeners()
	if currentHolder then
		detachVisuals(currentHolder)
	end

	currentHolder = char
	if not isPass then
		lastPasser = nil
		lastPassTime = 0
	end

	attachVisuals(char)

	local displayName = getDisplayName(char)
	PotatoHolderName.Value = char.Name
	StatusText.Value = "תפוח האדמה אצל " .. displayName

	local hrp = char:FindFirstChild("HumanoidRootPart")
	if not hrp then return end

	touchConn = hrp.Touched:Connect(function(hit)
		if not hit or not hit.Parent then return end
		local hitChar = hit:FindFirstAncestorOfClass("Model")
		if hitChar and hitChar ~= currentHolder and hitChar:FindFirstChildOfClass("Humanoid") then
			tryPassTo(hitChar)
		end
	end)

	proximityConn = RunService.Heartbeat:Connect(function()
		if not currentHolder or not isCharacterAlive(currentHolder) then
			disconnectListeners()
			return
		end
		local myHrp = currentHolder:FindFirstChild("HumanoidRootPart")
		if not myHrp then return end

		for _, other in ipairs(activeContestants) do
			if other ~= currentHolder and isCharacterAlive(other) then
				local otherHrp = other:FindFirstChild("HumanoidRootPart")
				if otherHrp and (myHrp.Position - otherHrp.Position).Magnitude <= 4.2 then
					tryPassTo(other)
					break
				end
			end
		end
	end)
end

function PotatoSystem.PickWeightedHolder(contestants)
	local candidates = {}
	local totalWeight = 0

	for _, char in ipairs(contestants) do
		if isCharacterAlive(char) then
			local player = Players:GetPlayerFromCharacter(char)
			local luck = player and PlayerData.GetLuck(player) or 0
			local weight = math.max(25, 100 - luck * 15)
			table.insert(candidates, {char = char, weight = weight})
			totalWeight += weight
		end
	end

	if #candidates == 0 then return nil end

	local roll = math.random() * totalWeight
	local acc = 0
	for _, entry in ipairs(candidates) do
		acc += entry.weight
		if roll <= acc then
			return entry.char
		end
	end
	return candidates[#candidates].char
end

function PotatoSystem.SetUrgent(isUrgent)
	if not currentHolder then return end
	local potato = currentHolder:FindFirstChild(POTATO_PART_NAME)
	if not potato then return end
	local fire = potato:FindFirstChild("PotatoFire")
	if isUrgent then
		potato.Color = Color3.fromRGB(255, 30, 15)
		if fire then fire.Size = 4.2 end
	else
		potato.Color = Color3.fromRGB(235, 115, 30)
		if fire then fire.Size = 2.2 end
	end
end

function PotatoSystem.ExplodeHolder()
	local victim = currentHolder
	if not victim then return nil end

	local hrp = victim:FindFirstChild("HumanoidRootPart")
	local pos = hrp and hrp.Position or Vector3.new(0, 5, 0)

	PotatoSystem.ClearPotato()

	-- Visual explosion (BlastPressure=0 so map & nearby survivors are untouched)
	local exp = Instance.new("Explosion")
	exp.Position = pos
	exp.BlastRadius = 12
	exp.BlastPressure = 0
	exp.DestroyJointRadiusPercent = 0
	exp.ExplosionType = Enum.ExplosionType.NoCraters
	exp.Parent = workspace
	PlaySound:FireAllClients("Explosion")

	-- Fiery shockwave sphere
	local burst = Instance.new("Part")
	burst.Name = "PotatoExplosionFX"
	burst.Shape = Enum.PartType.Ball
	burst.Anchored = true
	burst.CanCollide = false
	burst.Material = Enum.Material.Neon
	burst.Color = Color3.fromRGB(255, 95, 20)
	burst.Size = Vector3.new(7, 7, 7)
	burst.Position = pos
	burst.Transparency = 0.2
	burst.Parent = workspace
	Debris:AddItem(burst, 0.5)

	-- Kill & shatter the victim into flying pieces!
	local hum = victim:FindFirstChildOfClass("Humanoid")
	if hum then
		hum.Health = 0
	end
	victim:BreakJoints()

	for _, part in ipairs(victim:GetDescendants()) do
		if part:IsA("BasePart") then
			part.CanCollide = true
			local dir = (part.Position - pos)
			if dir.Magnitude < 0.1 then
				dir = Vector3.new(math.random(-10, 10), 6, math.random(-10, 10))
			end
			part.AssemblyLinearVelocity = dir.Unit * math.random(28, 48) + Vector3.new(0, math.random(18, 32), 0)
			part.AssemblyAngularVelocity = Vector3.new(math.random(-12, 12), math.random(-12, 12), math.random(-12, 12))
		end
	end

	return victim
end

return PotatoSystem
