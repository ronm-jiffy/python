local Lighting = game:GetService("Lighting")
local ReplicatedStorage = game:GetService("ReplicatedStorage")
local TweenService = game:GetService("TweenService")
local Workspace = game:GetService("Workspace")

local GameState = ReplicatedStorage:WaitForChild("GameState")
local Phase = GameState:WaitForChild("Phase")
local RoundNumber = GameState:WaitForChild("RoundNumber")
local CurrentMapId = GameState:WaitForChild("CurrentMapId")

local PRESETS = {
	LOBBY = {
		ClockTime = 13.5, Brightness = 2.2,
		Ambient = Color3.fromRGB(95, 100, 115), OutdoorAmbient = Color3.fromRGB(125, 130, 140),
		LampBrightness = 0.3, Flash = false,
	},
	ROUND_1 = { -- Morning (בוקר)
		ClockTime = 8.0, Brightness = 2.3,
		Ambient = Color3.fromRGB(105, 110, 120), OutdoorAmbient = Color3.fromRGB(150, 142, 128),
		LampBrightness = 0.25, Flash = false,
	},
	ROUND_2 = { -- Evening (ערב)
		ClockTime = 17.7, Brightness = 1.85,
		Ambient = Color3.fromRGB(110, 82, 76), OutdoorAmbient = Color3.fromRGB(170, 108, 82),
		LampBrightness = 1.2, Flash = false,
	},
	ROUND_3 = { -- Night (לילה + אורות מהבהבים!)
		ClockTime = 23.5, Brightness = 1.1,
		Ambient = Color3.fromRGB(54, 60, 88), OutdoorAmbient = Color3.fromRGB(58, 65, 92),
		LampBrightness = 2.8, Flash = true,
	},
}

local isFlashing = false

local function getArenaLamps()
	local arena = Workspace:FindFirstChild("Map") and Workspace.Map:FindFirstChild("Arena")
	local lightsFolder = arena and arena:FindFirstChild("ArenaLights")
	return lightsFolder and lightsFolder:GetChildren() or {}
end

-- Flashing Night Emergency Lights loop (alternating red/orange strobes in Round 3!)
task.spawn(function()
	local step = 0
	while true do
		if isFlashing then
			step += 1
			local lamps = getArenaLamps()
			for idx, lamp in ipairs(lamps) do
				if lamp:IsA("BasePart") then
					local pl = lamp:FindFirstChildOfClass("PointLight")
					local isRedPhase = ((idx + step) % 2 == 0)
					local col = isRedPhase and Color3.fromRGB(255, 45, 35) or Color3.fromRGB(255, 175, 45)
					lamp.Color = col
					if pl then
						pl.Color = col
						pl.Brightness = isRedPhase and 3.4 or 1.6
					end
				end
			end
			task.wait(0.45)
		else
			task.wait(0.35)
		end
	end
end)

local function applyPreset(preset)
	isFlashing = preset.Flash
	TweenService:Create(
		Lighting,
		TweenInfo.new(1.4, Enum.EasingStyle.Sine, Enum.EasingDirection.Out),
		{
			ClockTime = preset.ClockTime,
			Brightness = preset.Brightness,
			Ambient = preset.Ambient,
			OutdoorAmbient = preset.OutdoorAmbient,
		}
	):Play()

	if not isFlashing then
		for _, lamp in ipairs(getArenaLamps()) do
			if lamp:IsA("BasePart") then
				lamp.Color = Color3.fromRGB(255, 210, 130)
				local pl = lamp:FindFirstChildOfClass("PointLight")
				if pl then
					pl.Color = Color3.fromRGB(255, 220, 160)
					pl.Brightness = preset.LampBrightness
				end
			end
		end
	end
end

local function updateSky()
	local phase = Phase.Value
	local r = RoundNumber.Value

	if phase == "LOBBY" or phase == "GAME_OVER" then
		applyPreset(PRESETS.LOBBY)
	elseif r == 1 then
		applyPreset(PRESETS.ROUND_1)
	elseif r == 2 then
		applyPreset(PRESETS.ROUND_2)
	elseif r >= 3 then
		applyPreset(PRESETS.ROUND_3)
	end
end

Phase.Changed:Connect(updateSky)
RoundNumber.Changed:Connect(updateSky)
CurrentMapId.Changed:Connect(updateSky)
updateSky()
