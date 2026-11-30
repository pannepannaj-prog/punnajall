// Relay Socket.IO tanpa Firebase (server.js)
const { Server } = require("socket.io");
const io = new Server(3000, {
cors: { origin: "*" },
maxHttpBufferSize: 25e6 // 25MB untuk foto & video terenkripsi
});
const users = new Map();
io.on("connection", (socket) => {
socket.on("register", ({ userId }) => {
socket.userId = userId;
users.set(userId, socket.id);
io.emit("peer_status", { userId, isOnline: true });
});
socket.on("send_message", (payload, ack) => {
const targetSocket = users.get(payload.recipientId);
if (targetSocket) io.to(targetSocket).emit("receive_message", payload);
if (ack) ack({ status: targetSocket ? "DELIVERED" : "SENT" });
});
socket.on("disconnect", () => {
if (socket.userId) {
users.delete(socket.userId);
io.emit("peer_status", { userId: socket.userId, isOnline: false });
}
});
});
