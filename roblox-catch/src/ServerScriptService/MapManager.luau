local Workspace = game:GetService("Workspace")
local ServerStorage = game:GetService("ServerStorage")
local ReplicatedStorage = game:GetService("ReplicatedStorage")
local RunService = game:GetService("RunService")

local GameConfig = require(ReplicatedStorage:WaitForChild("GameConfig"))
local GameState = ReplicatedStorage:WaitForChild("GameState")
local CurrentMapId = GameState:WaitForChild("CurrentMapId")
local PotatoSystem = require(script.Parent:WaitForChild("PotatoSystem"))

local MapManager = {}

local activeConnections = {}
local contestantSpawns = {}
local currentMapDef = GameConfig.MAPS[1]
local currentWaypoints = {}

-- Default AI waypoints per map (bots also adapt automatically to any ArenaSpawns)
local MAP_WAYPOINTS = {
	Classic = {
		Vector3.new(-26, 1, -26), Vector3.new(26, 1, -26), Vector3.new(-26, 1, 26), Vector3.new(26, 1, 26),
		Vector3.new(-26, 1, 0), Vector3.new(26, 1, 0), Vector3.new(0, 1, 27), Vector3.new(0, 1, -27),
		Vector3.new(0, 1, 0), Vector3.new(0, 9.5, 0),
	},
	Mega = {
		Vector3.new(-40, 1, -22), Vector3.new(40, 1, -22), Vector3.new(-40, 1, 58), Vector3.new(40, 1, 58),
		Vector3.new(0, 1, 18), Vector3.new(-24, 10, -6), Vector3.new(24, 10, -6),
		Vector3.new(-24, 10, 42), Vector3.new(24, 10, 42), Vector3.new(0, 1, -12), Vector3.new(0, 1, 48),
	},
	Spiral = {
		Vector3.new(-27, 1, -27), Vector3.new(27, 1, -27), Vector3.new(-27, 1, 27), Vector3.new(27, 1, 27),
		Vector3.new(0, 1, -27), Vector3.new(0, 1, 27), Vector3.new(-27, 1, 0), Vector3.new(27, 1, 0),
		Vector3.new(-16, 1, -16), Vector3.new(16, 1, -16), Vector3.new(-16, 1, 16), Vector3.new(16, 1, 16),
		Vector3.new(0, 1, 0),
	},
	Factory = {
		Vector3.new(-27, 1, -25), Vector3.new(27, 1, -25), Vector3.new(-27, 1, 29), Vector3.new(27, 1, 29),
		Vector3.new(0, 1, -24), Vector3.new(0, 1, 28), Vector3.new(-26, 1, 2), Vector3.new(26, 1, 2),
		Vector3.new(0, 11, 2), Vector3.new(-12, 11, 2), Vector3.new(12, 11, 2),
	},
	Sky = {
		Vector3.new(-19, 5, -17), Vector3.new(19, 5, -17), Vector3.new(-19, 5, 21), Vector3.new(19, 5, 21),
		Vector3.new(0, 5, 21), Vector3.new(0, 5, -17), Vector3.new(-19, 5, 2), Vector3.new(19, 5, 2),
		Vector3.new(0, 12, 2),
	},
	Neon = {
		Vector3.new(-26, 1, -26), Vector3.new(26, 1, -26), Vector3.new(-26, 1, 26), Vector3.new(26, 1, 26),
		Vector3.new(-10, 1, 0), Vector3.new(10, 1, 0), Vector3.new(0, 1, -10), Vector3.new(0, 1, 10),
		Vector3.new(-24, 1, 0), Vector3.new(24, 1, 0), Vector3.new(0, 1, 24), Vector3.new(0, 1, -24),
	},
}

local function clearConnections()
	for _, conn in ipairs(activeConnections) do
		if conn and conn.Connected then
			conn:Disconnect()
		end
	end
	table.clear(activeConnections)
end

function MapManager.ClearContestantSpawns()
	table.clear(contestantSpawns)
end

function MapManager.SetContestantSpawn(char, pad)
	if char and pad then
		contestantSpawns[char] = pad
	end
end

function MapManager.GetContestantSpawn(char)
	return contestantSpawns[char]
end

-- Automatically attaches moving elevators, sliding walls, JumpPads, SpeedPads, and CloudFloor fall penalty
-- to ANY map cloned from ServerStorage.Maps (even after you edit it manually in Studio!)
local function wireDynamicMechanics(arena)
	-- 1. Moving Elevators & Sliding Walls (Factory or any custom map containing them)
	local elevW = arena:FindFirstChild("ElevatorWest", true)
	local elevE = arena:FindFirstChild("ElevatorEast", true)
	local slideN = arena:FindFirstChild("SlidingWallN", true)
	local slideS = arena:FindFirstChild("SlidingWallS", true)

	if elevW or elevE or slideN or slideS then
		local baseW = elevW and elevW.Position or nil
		local baseE = elevE and elevE.Position or nil
		local baseN = slideN and slideN.Position or nil
		local baseS = slideS and slideS.Position or nil
		local t0 = os.clock()

		local conn = RunService.Heartbeat:Connect(function()
			if not arena.Parent then return end
			local t = os.clock() - t0
			local s1 = (math.sin(t * 1.1) + 1) / 2
			local s2 = (math.sin(t * 1.1 + math.pi) + 1) / 2
			if elevW and baseW then
				elevW.Position = Vector3.new(baseW.X, 0.6 + s1 * 8.8, baseW.Z)
			end
			if elevE and baseE then
				elevE.Position = Vector3.new(baseE.X, 0.6 + s2 * 8.8, baseE.Z)
			end
			local slideX = math.sin(t * 0.9) * 14
			if slideN and baseN then
				slideN.Position = Vector3.new(baseN.X + slideX, baseN.Y, baseN.Z)
			end
			if slideS and baseS then
				slideS.Position = Vector3.new(baseS.X - slideX, baseS.Y, baseS.Z)
			end
		end)
		table.insert(activeConnections, conn)
	end

	-- 2. JumpPads, SpeedPads, and CloudFloor Fall Penalty
	local jumpCooldown = {}
	local boostCooldown = {}
	local fallCooldown = {}

	for _, desc in ipairs(arena:GetDescendants()) do
		if desc:IsA("BasePart") then
			if desc.Name == "JumpPad" then
				local conn = desc.Touched:Connect(function(hit)
					local char = hit and hit:FindFirstAncestorOfClass("Model")
					local hrp = char and char:FindFirstChild("HumanoidRootPart")
					if hrp then
						local now = os.clock()
						if (jumpCooldown[char] or 0) + 0.5 < now then
							jumpCooldown[char] = now
							hrp.AssemblyLinearVelocity = Vector3.new(hrp.AssemblyLinearVelocity.X, 62, hrp.AssemblyLinearVelocity.Z)
						end
					end
				end)
				table.insert(activeConnections, conn)

			elseif desc.Name == "SpeedPad" then
				local conn = desc.Touched:Connect(function(hit)
					local char = hit and hit:FindFirstAncestorOfClass("Model")
					local hum = char and char:FindFirstChildOfClass("Humanoid")
					if hum then
						local now = os.clock()
						if (boostCooldown[char] or 0) + 2.5 < now then
							boostCooldown[char] = now
							hum.WalkSpeed += 5
							task.delay(1.8, function()
								if hum and hum.Parent then
									if PotatoSystem.GetHolder() == char then
										PotatoSystem.RefreshHolderSpeed()
									else
										hum.WalkSpeed = GameConfig.BASE_WALK_SPEED
									end
								end
							end)
						end
					end
				end)
				table.insert(activeConnections, conn)

			elseif desc.Name == "CloudFloor" then
				local conn = desc.Touched:Connect(function(hit)
					local char = hit and hit:FindFirstAncestorOfClass("Model")
					local hum = char and char:FindFirstChildOfClass("Humanoid")
					local hrp = char and char:FindFirstChild("HumanoidRootPart")
					if not hum or not hrp or hum.Health <= 0 then return end

					local now = os.clock()
					if (fallCooldown[char] or 0) + 2.4 > now then return end
					fallCooldown[char] = now

					local pad = contestantSpawns[char]
					if not pad or not pad.Parent then
						local spawns = MapManager.GetArenaSpawns()
						pad = spawns[1]
					end
					if pad then
						hrp.AssemblyLinearVelocity = Vector3.zero
						hrp.AssemblyAngularVelocity = Vector3.zero
						char:PivotTo(pad.CFrame + Vector3.new(0, 3.5, 0))
					end

					hum.WalkSpeed = 0
					hum.JumpPower = 0

					local head = char:FindFirstChild("Head")
					local dizzyTag = nil
					if head then
						local oldTag = head:FindFirstChild("DizzyPenaltyTag")
						if oldTag then oldTag:Destroy() end
						dizzyTag = Instance.new("BillboardGui")
						dizzyTag.Name = "DizzyPenaltyTag"
						dizzyTag.Size = UDim2.new(0, 150, 0, 34)
						dizzyTag.StudsOffset = Vector3.new(0, 3.8, 0)
						dizzyTag.AlwaysOnTop = true
						dizzyTag.Parent = head

						local lbl = Instance.new("TextLabel")
						lbl.Size = UDim2.fromScale(1, 1)
						lbl.BackgroundColor3 = Color3.fromRGB(45, 165, 245)
						lbl.BackgroundTransparency = 0.1
						lbl.TextColor3 = Color3.fromRGB(255, 255, 255)
						lbl.Font = Enum.Font.GothamBold
						lbl.TextScaled = true
						lbl.Text = "נפלת! סחרחורת..."
						lbl.Parent = dizzyTag

						local c = Instance.new("UICorner")
						c.CornerRadius = UDim.new(0, 8)
						c.Parent = lbl
					end

					task.delay(2.0, function()
						if dizzyTag and dizzyTag.Parent then dizzyTag:Destroy() end
						if hum and hum.Parent and hum.Health > 0 then
							hum.JumpPower = 50
							if PotatoSystem.GetHolder() == char then
								PotatoSystem.RefreshHolderSpeed()
							else
								hum.WalkSpeed = GameConfig.BASE_WALK_SPEED
							end
						end
					end)
				end)
				table.insert(activeConnections, conn)
			end
		end
	end
end

function MapManager.GetMapDef(mapId)
	for _, m in ipairs(GameConfig.MAPS) do
		if m.Id == mapId then return m end
	end
	return GameConfig.MAPS[1]
end

function MapManager.LoadMap(mapId)
	clearConnections()

	local def = MapManager.GetMapDef(mapId)
	currentMapDef = def

	local mapsFolder = ServerStorage:WaitForChild("Maps")
	local template = mapsFolder:FindFirstChild(def.Id) or mapsFolder:FindFirstChild("Classic")

	local mapRoot = Workspace:WaitForChild("Map")
	local oldArena = mapRoot:FindFirstChild("Arena")
	if oldArena then oldArena:Destroy() end

	local newArena = template:Clone()
	newArena.Name = "Arena"
	newArena.Parent = mapRoot

	wireDynamicMechanics(newArena)
	currentWaypoints = MAP_WAYPOINTS[def.Id] or MAP_WAYPOINTS.Classic
	CurrentMapId.Value = def.Id

	return def
end

function MapManager.GetCurrentMapDef()
	return currentMapDef
end

function MapManager.GetCurrentRoundDuration()
	return (currentMapDef and currentMapDef.RoundDuration) or GameConfig.ROUND_DURATION
end

function MapManager.GetCurrentWaypoints()
	return currentWaypoints
end

function MapManager.GetArenaSpawns()
	local mapRoot = Workspace:FindFirstChild("Map")
	local arena = mapRoot and mapRoot:FindFirstChild("Arena")
	local spawnsFolder = arena and arena:FindFirstChild("ArenaSpawns")
	local spawns = {}
	if spawnsFolder then
		for _, child in ipairs(spawnsFolder:GetChildren()) do
			if child:IsA("BasePart") then
				table.insert(spawns, child)
			end
		end
	end
	table.sort(spawns, function(a, b) return a.Name < b.Name end)
	for i = #spawns, 2, -1 do
		local j = math.random(1, i)
		spawns[i], spawns[j] = spawns[j], spawns[i]
	end
	return spawns
end

return MapManager
