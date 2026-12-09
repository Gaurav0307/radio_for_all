FROM node:22-alpine AS ui-builder
WORKDIR /src
COPY package.json package-lock.json* ./
RUN npm ci
COPY client ./client
RUN npm run build

FROM golang:1.26-alpine AS go-builder
WORKDIR /src/golang
COPY golang/go.mod golang/go.sum ./
RUN go mod download
COPY golang ./
COPY --from=ui-builder /src/golang/dist ./dist
RUN CGO_ENABLED=0 go build -o /out/radio-for-all .

FROM alpine:3.21
RUN apk add --no-cache ca-certificates tzdata
WORKDIR /app
COPY --from=go-builder /out/radio-for-all /app/radio-for-all

VOLUME ["/app/data", "/app/uploads"]
EXPOSE 8080

ENV PORT=8080
CMD ["/app/radio-for-all"]
