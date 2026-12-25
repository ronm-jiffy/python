local Players = game:GetService("Players")
local PathfindingService = game:GetService("PathfindingService")
local Workspace = game:GetService("Workspace")
local ReplicatedStorage = game:GetService("ReplicatedStorage")

local GameConfig = require(ReplicatedStorage:WaitForChild("GameConfig"))
local PotatoSystem = require(script.Parent:WaitForChild("PotatoSystem"))
local MapManager = require(script.Parent:WaitForChild("MapManager"))

local function getWaypoints()
	local wps = MapManager.GetCurrentWaypoints()
	if wps and #wps > 0 then return wps end
	return ARENA_WAYPOINTS
end

local BotSystem = {}

local activeBots = {}

local BOT_PROFILES = {
	{ Name = "Bot_Alex",  Torso = Color3.fromRGB(55, 130, 235), Legs = Color3.fromRGB(40, 50, 70),  Skin = Color3.fromRGB(245, 205, 165) },
	{ Name = "Bot_Maya",  Torso = Color3.fromRGB(165, 75, 225), Legs = Color3.fromRGB(45, 40, 65),  Skin = Color3.fromRGB(235, 190, 150) },
	{ Name = "Bot_Omer",  Torso = Color3.fromRGB(45, 185, 130), Legs = Color3.fromRGB(35, 55, 50),  Skin = Color3.fromRGB(220, 175, 135) },
	{ Name = "Bot_Noa",   Torso = Color3.fromRGB(230, 80, 120), Legs = Color3.fromRGB(55, 38, 48),  Skin = Color3.fromRGB(248, 212, 178) },
}

local ARENA_WAYPOINTS = {
	Vector3.new(-26, 1, -26),
	Vector3.new(26, 1, -26),
	Vector3.new(-26, 1, 26),
	Vector3.new(26, 1, 26),
	Vector3.new(-26, 1, 0),
	Vector3.new(26, 1, 0),
	Vector3.new(0, 1, 27),
	Vector3.new(0, 1, -27),
	Vector3.new(-15, 1, 25),
	Vector3.new(15, 1, 25),
	Vector3.new(-15, 1, -25),
	Vector3.new(15, 1, -25),
	Vector3.new(0, 1, 0),
	Vector3.new(0, 9.5, 0),
}

local function getBotsFolder()
	local f = Workspace:FindFirstChild("ActiveBots")
	if not f then
		f = Instance.new("Folder")
		f.Name = "ActiveBots"
		f.Parent = Workspace
	end
	return f
end

local function createBotModel(profile, spawnCFrame)
	local desc = Instance.new("HumanoidDescription")
	desc.HeadColor = profile.Skin
	desc.LeftArmColor = profile.Torso
	desc.RightArmColor = profile.Torso
	desc.TorsoColor = profile.Torso
	desc.LeftLegColor = profile.Legs
	desc.RightLegColor = profile.Legs

	local ok, model = pcall(function()
		return Players:CreateHumanoidModelFromDescription(desc, Enum.HumanoidRigType.R15)
	end)

	if not ok or not model then
		model = Instance.new("Model")
		local hrp = Instance.new("Part")
		hrp.Name = "HumanoidRootPart"
		hrp.Size = Vector3.new(2, 2, 1)
		hrp.Color = profile.Torso
		hrp.Parent = model

		local head = Instance.new("Part")
		head.Name = "Head"
		head.Size = Vector3.new(1.4, 1.4, 1.4)
		head.Color = profile.Skin
		head.CFrame = hrp.CFrame * CFrame.new(0, 1.8, 0)
		head.Parent = model

		local w = Instance.new("WeldConstraint")
		w.Part0 = hrp
		w.Part1 = head
		w.Parent = head

		local hum = Instance.new("Humanoid")
		hum.HipHeight = 2
		hum.Parent = model
		model.PrimaryPart = hrp
	end

	model.Name = profile.Name
	local hum = model:FindFirstChildOfClass("Humanoid")
	if hum then
		hum.WalkSpeed = GameConfig.BASE_WALK_SPEED
		hum.JumpPower = 50
		hum.AutoRotate = true
		hum.DisplayName = profile.Name
		hum.DisplayDistanceType = Enum.HumanoidDisplayDistanceType.Viewer
	end

	for _, p in ipairs(model:GetDescendants()) do
		if p:IsA("BasePart") then
			p.Anchored = false
		end
	end

	model:PivotTo(spawnCFrame + Vector3.new(0, 3.5, 0))
	model.Parent = getBotsFolder()

	local hrp = model:FindFirstChild("HumanoidRootPart")
	if hrp then
		pcall(function()
			hrp:SetNetworkOwner(nil)
		end)
	end

	return model
end

local function isAlive(char)
	if not char or not char.Parent then return false end
	local hum = char:FindFirstChildOfClass("Humanoid")
	local hrp = char:FindFirstChild("HumanoidRootPart")
	return hum ~= nil and hum.Health > 0 and hrp ~= nil
end

local function flatDist(a, b)
	local dx = a.X - b.X
	local dz = a.Z - b.Z
	return math.sqrt(dx * dx + dz * dz)
end

local function hasClearLineOfSight(fromPos, toPos, ignoreList)
	local params = RaycastParams.new()
	params.FilterType = Enum.RaycastFilterType.Exclude
	params.FilterDescendantsInstances = ignoreList
	-- Cast at waist height so floor/slight bumps don't block LOS
	local res = Workspace:Raycast(fromPos + Vector3.new(0, 1, 0), (toPos - fromPos), params)
	return res == nil
end

-- Smoothly follow a path without pausing between waypoints
local function followPathSmooth(bot, targetPos, maxDuration, abortFn)
	local hum = bot:FindFirstChildOfClass("Humanoid")
	local hrp = bot:FindFirstChild("HumanoidRootPart")
	if not hum or not hrp then return end

	local path = PathfindingService:CreatePath({
		AgentRadius = 2.4,
		AgentHeight = 5.5,
		AgentCanJump = true,
		WaypointSpacing = 5,
	})

	local ok = pcall(function()
		path:ComputeAsync(hrp.Position, targetPos)
	end)

	if not ok or path.Status ~= Enum.PathStatus.Success then
		hum:MoveTo(targetPos)
		task.wait(0.25)
		return
	end

	local waypoints = path:GetWaypoints()
	if #waypoints < 2 then
		hum:MoveTo(targetPos)
		task.wait(0.15)
		return
	end

	local startTime = os.clock()
	local idx = 2
	hum:MoveTo(waypoints[idx].Position)
	if waypoints[idx].Action == Enum.PathWaypointAction.Jump then
		hum.Jump = true
	end

	while isAlive(bot) and idx <= #waypoints do
		if abortFn and abortFn() then return end
		if os.clock() - startTime >= maxDuration then return end

		local wp = waypoints[idx]
		-- Advance smoothly BEFORE reaching the exact point so WalkSpeed never decelerates!
		if flatDist(hrp.Position, wp.Position) <= 4.5 then
			idx += 1
			if idx <= #waypoints then
				local nextWp = waypoints[idx]
				if nextWp.Action == Enum.PathWaypointAction.Jump then
					hum.Jump = true
				end
				hum:MoveTo(nextWp.Position)
			end
		end

		task.wait(0.06)
	end
end

local function runBotAI(bot, getAliveList)
	local state = activeBots[bot]
	local currentFleeTarget = nil
	local lastStuckPos = nil
	local lastStuckTime = os.clock()

	while state and state.running and isAlive(bot) do
		local hum = bot:FindFirstChildOfClass("Humanoid")
		local hrp = bot:FindFirstChild("HumanoidRootPart")
		if not hum or not hrp then break end

		-- True real-time stuck check (once every 1.0 full second — ZERO false-positive hops!)
		local now = os.clock()
		if now - lastStuckTime >= 1.0 then
			if lastStuckPos and flatDist(hrp.Position, lastStuckPos) < 2.5 then
				hum.Jump = true
				currentFleeTarget = getWaypoints()[math.random(1, #getWaypoints())]
			end
			lastStuckPos = hrp.Position
			lastStuckTime = now
		end

		local holder = PotatoSystem.GetHolder()
		local aliveList = getAliveList()

		if holder == bot then
			-- CHASER MODE: Sprint smoothly at full boosted WalkSpeed (18/20/22)!
			local bestTarget = nil
			local bestDist = math.huge
			local fallbackTarget = nil
			local fallbackDist = math.huge

			for _, other in ipairs(aliveList) do
				if other ~= bot and isAlive(other) then
					local oHrp = other:FindFirstChild("HumanoidRootPart")
					if oHrp then
						local d = (hrp.Position - oHrp.Position).Magnitude
						if PotatoSystem.CanPassTo(other) then
							if d < bestDist then
								bestDist = d
								bestTarget = other
							end
						else
							if d < fallbackDist then
								fallbackDist = d
								fallbackTarget = other
							end
						end
					end
				end
			end

			local target = bestTarget or fallbackTarget
			if target and isAlive(target) then
				local tHrp = target:FindFirstChild("HumanoidRootPart")
				if tHrp then
					local dist = (hrp.Position - tHrp.Position).Magnitude
					-- Direct uninterrupted chase when in clear line of sight (up to 26 studs)
					if dist <= 26 and math.abs(hrp.Position.Y - tHrp.Position.Y) < 4 and hasClearLineOfSight(hrp.Position, tHrp.Position, {bot, target}) then
						-- Lead target slightly by velocity for crisp, responsive pursuit
						local leadPos = tHrp.Position + tHrp.AssemblyLinearVelocity * 0.12
						hum:MoveTo(leadPos)
						task.wait(0.1)
					else
						local dest = tHrp.Position
						followPathSmooth(bot, dest, 0.75, function()
							if not state.running or PotatoSystem.GetHolder() ~= bot or not isAlive(target) then
								return true
							end
							-- Break out immediately to direct sprint if we gain clear LOS
							local curT = target:FindFirstChild("HumanoidRootPart")
							if curT and (hrp.Position - curT.Position).Magnitude <= 18
								and math.abs(hrp.Position.Y - curT.Position.Y) < 4
								and hasClearLineOfSight(hrp.Position, curT.Position, {bot, target}) then
								return true
							end
							return false
						end)
					end
				else
					task.wait(0.15)
				end
			else
				task.wait(0.2)
			end
		else
			-- RUNNER MODE: Smoothly sprint to far corners/cover away from holder
			local holderHrp = (holder and isAlive(holder)) and holder:FindFirstChild("HumanoidRootPart") or nil

			if holderHrp then
				local distToHolder = (hrp.Position - holderHrp.Position).Magnitude
				local needNewTarget = (currentFleeTarget == nil)
					or (flatDist(hrp.Position, currentFleeTarget) < 5)
					or (distToHolder < 16)

				if needNewTarget then
					local wps = getWaypoints()
					local bestWp = wps[1]
					local bestScore = -math.huge
					for _, wp in ipairs(wps) do
						local dFromHolder = (wp - holderHrp.Position).Magnitude
						local dFromMe = (wp - hrp.Position).Magnitude
						local score = dFromHolder * 1.4 - dFromMe * 0.2 + math.random(-6, 6)
						if score > bestScore then
							bestScore = score
							bestWp = wp
						end
					end
					currentFleeTarget = bestWp
				end

				followPathSmooth(bot, currentFleeTarget, 1.5, function()
					if not state.running or PotatoSystem.GetHolder() == bot then return true end
					local h = PotatoSystem.GetHolder()
					local hHrp = h and h:FindFirstChild("HumanoidRootPart")
					if hHrp and (hrp.Position - hHrp.Position).Magnitude < 13 then
						return true
					end
					return false
				end)
			else
				task.wait(0.25)
			end
		end
	end

	activeBots[bot] = nil
end

function BotSystem.SpawnBots(count, spawnPads, getAliveList)
	local spawned = {}
	for i = 1, count do
		local profile = BOT_PROFILES[((i - 1) % #BOT_PROFILES) + 1]
		local pad = spawnPads[((i - 1) % #spawnPads) + 1]
		local bot = createBotModel(profile, pad.CFrame)
		activeBots[bot] = { running = true }
		table.insert(spawned, bot)

		task.spawn(function()
			runBotAI(bot, getAliveList)
		end)
	end
	return spawned
end

function BotSystem.ClearAllBots()
	for bot, state in pairs(activeBots) do
		state.running = false
		if bot and bot.Parent then
			bot:Destroy()
		end
	end
	table.clear(activeBots)

	local folder = Workspace:FindFirstChild("ActiveBots")
	if folder then
		folder:ClearAllChildren()
	end
end

return BotSystem
