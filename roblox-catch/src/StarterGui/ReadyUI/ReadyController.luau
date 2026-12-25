local ReplicatedStorage = game:GetService("ReplicatedStorage")

local Remotes = ReplicatedStorage:WaitForChild("Remotes")
local ReadyToggle = Remotes:WaitForChild("ReadyToggle")
local ReadyUpdate = Remotes:WaitForChild("ReadyUpdate")

local btn = script.Parent:WaitForChild("ReadyButton")

btn.MouseButton1Click:Connect(function()
	ReadyToggle:FireServer()
end)

ReadyUpdate.OnClientEvent:Connect(function(payload)
	if not payload then return end
	btn.Visible = (payload.isOpen == true)
	local countStr = "(" .. tostring(payload.readyCount or 0) .. "/" .. tostring(payload.totalCount or 1) .. ")"
	if payload.isMeReady then
		btn.Text = "READY ✓ " .. countStr
		btn.BackgroundColor3 = Color3.fromRGB(45, 195, 105)
	else
		btn.Text = "READY " .. countStr
		btn.BackgroundColor3 = Color3.fromRGB(45, 130, 230)
	end
end)

-- Request current state immediately on join (prevents join race condition)
ReadyToggle:FireServer("Sync")
