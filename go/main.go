package main

import (
	"log"
	"os"
	"os/signal"
	"strconv"
	"syscall"
	"time"

	_ "github.com/joho/godotenv/autoload"
)

func main() {
	cfg := Config{
		Token:               mustEnv("DISCORD_TOKEN"),
		GuildID:             mustEnv("DISCORD_GUILD_ID"),
		AlertChannelID:      mustEnv("ALERT_CHANNEL_ID"),
		Threshold:           envFloat("THRESHOLD", 0.01),
		MaxFeeChangePercent: envFloat("MAX_FEE_CHANGE_PERCENT", 50),
		CheckInterval:       time.Duration(envInt("CHECK_INTERVAL_SEC", 10)) * time.Second,
	}

	bot, err := NewBot(cfg)
	if err != nil {
		log.Fatalf("NewBot: %v", err)
	}

	if err := bot.Start(); err != nil {
		log.Fatalf("Start: %v", err)
	}
	defer bot.Stop()

	stop := make(chan os.Signal, 1)
	signal.Notify(stop, syscall.SIGINT, syscall.SIGTERM)
	<-stop

	log.Println("Shutting down...")
}

func mustEnv(key string) string {
	v := os.Getenv(key)
	if v == "" {
		log.Fatalf("env %s is required", key)
	}
	return v
}

func envFloat(key string, def float64) float64 {
	v := os.Getenv(key)
	if v == "" {
		return def
	}
	f, err := strconv.ParseFloat(v, 64)
	if err != nil {
		log.Fatalf("env %s must be float: %v", key, err)
	}
	return f
}

func envInt(key string, def int) int {
	v := os.Getenv(key)
	if v == "" {
		return def
	}
	n, err := strconv.Atoi(v)
	if err != nil {
		log.Fatalf("env %s must be int: %v", key, err)
	}
	return n
}
