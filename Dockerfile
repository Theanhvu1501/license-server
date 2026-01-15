# Sử dụng Node.js LTS version
FROM node:20-alpine

# Tạo thư mục làm việc
WORKDIR /app

# Copy package files
COPY package*.json ./

# Cài đặt dependencies
RUN npm ci --only=production

# Copy toàn bộ source code
COPY . .

# Tạo thư mục cho database (nếu chưa có)
RUN mkdir -p /app/data

# Expose port
EXPOSE 3000

# Chạy server
CMD ["node", "server.js"]
