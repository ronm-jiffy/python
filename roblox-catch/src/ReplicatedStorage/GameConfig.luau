local GameConfig = {
	-- Timings (seconds)
	LOBBY_WAIT_TIME = 20,       -- 20s total in Lobby
	VOTE_DURATION = 15,         -- First 15s = voting open; last 5s = preview winning map through window!
	ROUND_DURATION = 20,        -- Default round duration (overridden per map)
	URGENT_THRESHOLD = 5,       -- Red/urgent visuals & C4 bomb ticking in last 5s
	TOTAL_ROUNDS = 3,           -- 3 rounds per match
	BETWEEN_ROUND_DELAY = 3,    -- Pause between rounds after explosion
	RESULTS_DISPLAY_TIME = 5,   -- Winner display before next lobby countdown

	-- Match & Potato Rules
	MAX_PLAYERS_PER_MATCH = 4,
	PASS_COOLDOWN_SAME_PLAYER = 2.0, -- Cannot pass back to previous holder for 2s

	-- Speed scaling for Hot Potato holder (steps of +2)
	BASE_WALK_SPEED = 16,
	HOLDER_SPEED_BY_OTHERS = {
		[3] = 18,
		[2] = 20,
		[1] = 22,
	},

	-- Placement Coin Rewards
	PLACEMENT_REWARDS = {
		[1] = 40,
		[2] = 30,
		[3] = 20,
		[4] = 10,
	},

	-- Maps Registry (6 distinct maps!)
	MAPS = {
		{
			Id = "Classic",
			Name = "מחסן קלאסי",
			Subtitle = "מבוך + במה וקופסאות (20 שנ')",
			RoundDuration = 20,
			MusicAsset = "rbxassetid://1843599021", -- Fun Arcade
			AccentColor = Color3.fromRGB(255, 130, 35),
		},
		{
			Id = "Mega",
			Name = "הארנה הענקית",
			Subtitle = "מפה גדולה + מגדלים (30 שנ')",
			RoundDuration = 30,
			MusicAsset = "rbxassetid://1846877825", -- Big Showdown
			AccentColor = Color3.fromRGB(255, 195, 45),
		},
		{
			Id = "Spiral",
			Name = "מבוך הספירלה",
			Subtitle = "טבעות מבוך וקיצורי דרך (20 שנ')",
			RoundDuration = 20,
			MusicAsset = "rbxassetid://1847683499", -- Running Faster A
			AccentColor = Color3.fromRGB(235, 165, 65),
		},
		{
			Id = "Factory",
			Name = "המפעל הדינמי",
			Subtitle = "מעליות + קירות זזים! (22 שנ')",
			RoundDuration = 22,
			MusicAsset = "rbxassetid://9045431583", -- Rush Out
			AccentColor = Color3.fromRGB(255, 90, 50),
		},
		{
			Id = "Sky",
			Name = "גשרים בשמיים",
			Subtitle = "איים מרחפים + פאדים מקפיצים (20 שנ')",
			RoundDuration = 20,
			MusicAsset = "rbxassetid://1847681727", -- Motivating Forces A
			AccentColor = Color3.fromRGB(70, 210, 255),
		},
		{
			Id = "Neon",
			Name = "ארנת הניאון",
			Subtitle = "פאדי מהירות + עמודי סייבר (20 שנ')",
			RoundDuration = 20,
			MusicAsset = "rbxassetid://133292863339310", -- Neon Overdrive
			AccentColor = Color3.fromRGB(215, 70, 255),
		},
	},

	-- Shop: Luck Upgrade Costs (Levels 1..5)
	MAX_LUCK_LEVEL = 5,
	LUCK_COSTS = { 20, 40, 70, 110, 160 },

	-- Shop: Skins
	SKINS = {
		{ Id = "Default", Name = "רגיל", Price = 0, PreviewColor = Color3.fromRGB(160, 165, 175), Torso = nil },
		{ Id = "Fire", Name = "אש לוהטת", Price = 30, PreviewColor = Color3.fromRGB(255, 85, 25), Torso = Color3.fromRGB(220, 50, 20), Limbs = Color3.fromRGB(255, 130, 30), Head = Color3.fromRGB(255, 180, 60), Accent = Color3.fromRGB(255, 110, 20) },
		{ Id = "Ice", Name = "קרח קפוא", Price = 50, PreviewColor = Color3.fromRGB(95, 215, 255), Torso = Color3.fromRGB(55, 175, 235), Limbs = Color3.fromRGB(135, 225, 255), Head = Color3.fromRGB(205, 245, 255), Accent = Color3.fromRGB(120, 230, 255) },
		{ Id = "Cyber", Name = "ניאון סייבר", Price = 80, PreviewColor = Color3.fromRGB(45, 255, 190), Torso = Color3.fromRGB(28, 32, 42), Limbs = Color3.fromRGB(35, 235, 175), Head = Color3.fromRGB(45, 50, 62), Accent = Color3.fromRGB(45, 255, 190) },
		{ Id = "Gold", Name = "זהב מלכותי", Price = 120, PreviewColor = Color3.fromRGB(255, 205, 45), Torso = Color3.fromRGB(245, 185, 30), Limbs = Color3.fromRGB(255, 215, 70), Head = Color3.fromRGB(255, 230, 110), Accent = Color3.fromRGB(255, 215, 50) },
	},
}

return GameConfig
