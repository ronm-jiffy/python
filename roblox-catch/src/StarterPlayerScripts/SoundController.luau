local ReplicatedStorage = game:GetService("ReplicatedStorage")
local SoundService = game:GetService("SoundService")

local GameConfig = require(ReplicatedStorage:WaitForChild("GameConfig"))
local Remotes = ReplicatedStorage:WaitForChild("Remotes")
local PlaySound = Remotes:WaitForChild("PlaySound")
local CoinPopup = Remotes:WaitForChild("CoinPopup")
local GameState = ReplicatedStorage:WaitForChild("GameState")
local Phase = GameState:WaitForChild("Phase")
local TimeLeft = GameState:WaitForChild("TimeLeft")
local CurrentMapId = GameState:WaitForChild("CurrentMapId")

local audioFolder = Instance.new("Folder")
audioFolder.Name = "GameAudio"
audioFolder.Parent = SoundService

local deviceOut = Instance.new("AudioDeviceOutput")
deviceOut.Name = "GameAudioOutput"
deviceOut.Parent = audioFolder

local ASSETS = {
	Explosion = "rbxassetid://138533090376585", -- Explosion Blast Impact Boom
	Tick      = "rbxassetid://76810240098992",  -- Classic C4 Bomb Beep
	Pass      = "rbxassetid://9114446852",      -- Fire Whoosh
	Coin      = "rbxassetid://135483737426662", -- Coin Collect
	BGM       = "rbxassetid://1843599021",      -- Default Fun Arcade
}

local players = {}
for key, asset in pairs(ASSETS) do
	local ap = Instance.new("AudioPlayer")
	ap.Name = key .. "Player"
	ap.Asset = asset
	ap.Looping = (key == "BGM")
	ap.Volume = (key == "BGM") and 0.16 or ((key == "Tick") and 1.65 or 1.0)
	ap.Parent = audioFolder

	local wire = Instance.new("Wire")
	wire.SourceInstance = ap
	wire.TargetInstance = deviceOut
	wire.Parent = ap

	players[key] = ap
end

local bgm = players["BGM"]
if bgm then bgm:Play() end

local function getMapMusic(mapId)
	for _, m in ipairs(GameConfig.MAPS) do
		if m.Id == mapId then
			return m.MusicAsset
		end
	end
	return ASSETS.BGM
end

local function switchMapMusic()
	if not bgm then return end
	local targetAsset = getMapMusic(CurrentMapId.Value)
	if bgm.Asset ~= targetAsset then
		bgm:Stop()
		bgm.Asset = targetAsset
		bgm.TimePosition = 0
		bgm:Play()
	end
end

-- Strong Audio Ducking during the last 5 seconds so the Bomb Beep ALWAYS cuts through loud & clear!
local function updateMusicMix()
	if not bgm then return end
	if Phase.Value == "ROUND" then
		if TimeLeft.Value <= 5 and TimeLeft.Value >= 1 then
			bgm.Volume = 0.04 -- Duck music almost silent so bomb ticking is crystal clear!
			bgm.PlaybackSpeed = 1.08
		else
			bgm.Volume = 0.18
			bgm.PlaybackSpeed = 1.02
		end
	else
		bgm.Volume = 0.14
		bgm.PlaybackSpeed = 1.0
	end
end

CurrentMapId.Changed:Connect(switchMapMusic)
Phase.Changed:Connect(updateMusicMix)
TimeLeft.Changed:Connect(updateMusicMix)
switchMapMusic()
updateMusicMix()

local function trigger(name, playbackSpeed, volume)
	local ap = players[name]
	if not ap then return end
	ap.PlaybackSpeed = playbackSpeed or 1
	if volume then ap.Volume = volume end
	ap.TimePosition = 0
	ap:Play()
end

PlaySound.OnClientEvent:Connect(function(soundName, param)
	if soundName == "Tick" then
		local secLeft = tonumber(param) or 5
		local pitch = 1.0 + (5 - math.clamp(secLeft, 1, 5)) * 0.09
		trigger("Tick", pitch, 1.75)
		if secLeft == 3 or secLeft == 2 then
			task.delay(0.45, function()
				trigger("Tick", pitch + 0.05, 1.8)
			end)
		elseif secLeft == 1 then
			task.delay(0.30, function()
				trigger("Tick", pitch + 0.10, 1.85)
			end)
			task.delay(0.60, function()
				trigger("Tick", pitch + 0.16, 1.9)
			end)
		end
	elseif soundName == "Explosion" then
		trigger("Explosion", 1.0, 1.5)
	elseif soundName == "Pass" then
		trigger("Pass", 1.15, 0.95)
	elseif soundName == "Coin" then
		trigger("Coin", 1.05, 0.85)
	end
end)

CoinPopup.OnClientEvent:Connect(function()
	trigger("Coin", 1.05, 0.85)
end)
