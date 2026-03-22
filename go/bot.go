package main

import (
	"fmt"
	"log"
	"math"
	"time"

	"github.com/bwmarrin/discordgo"
)

type Config struct {
	Token               string
	GuildID             string
	AlertChannelID      string
	Threshold           float64
	MaxFeeChangePercent float64
	CheckInterval       time.Duration
}

type Bot struct {
	session   *discordgo.Session
	cfg       Config
	lastRatio float64
}

func NewBot(cfg Config) (*Bot, error) {
	s, err := discordgo.New("Bot " + cfg.Token)
	if err != nil {
		return nil, fmt.Errorf("create session: %w", err)
	}
	return &Bot{session: s, cfg: cfg}, nil
}

func GetFee(ratio float64) float64 {
	if ratio < 0.90 {
		return 2.50
	} else if ratio < 0.95 {
		return 1.50
	} else if ratio < 1.00 {
		return 0.50
	} else if ratio < 1.05 {
		return 0.25
	} else if ratio < 1.10 {
		return 0.10
	} else {
		return 0.00
	}
}

func (b *Bot) Start() error {
	b.session.AddHandler(b.handleInteraction)

	if err := b.session.Open(); err != nil {
		return fmt.Errorf("open session: %w", err)
	}

	cmd := &discordgo.ApplicationCommand{
		Name:        "ratio",
		Description: "Get current vault buffer ratio",
	}
	if _, err := b.session.ApplicationCommandCreate(b.session.State.User.ID, b.cfg.GuildID, cmd); err != nil {
		return fmt.Errorf("register command: %w", err)
	}

	log.Println("Bot started, /ratio registered")

	ratio, err := FetchRatio()
	if err != nil {
		log.Printf("Initial fetch failed: %v", err)
	} else {
		b.lastRatio = ratio
		log.Printf("Initial ratio: %.6f", ratio)
	}

	go b.startMonitor()
	return nil
}

func (b *Bot) Stop() {
	b.session.Close()
}

func (b *Bot) handleInteraction(s *discordgo.Session, i *discordgo.InteractionCreate) {
	if i.Type != discordgo.InteractionApplicationCommand {
		return
	}
	if i.ApplicationCommandData().Name != "ratio" {
		return
	}

	ratio, err := FetchRatio()
	var content string
	if err != nil {
		content = fmt.Sprintf("Error fetching ratio: %v", err)
	} else {
		fee := GetFee(ratio)
		content = fmt.Sprintf("Vault buffer ratio: `%.4f`\nCurrent withdrawal fee: `%.2f%%`", ratio, fee)
	}

	s.InteractionRespond(i.Interaction, &discordgo.InteractionResponse{
		Type: discordgo.InteractionResponseChannelMessageWithSource,
		Data: &discordgo.InteractionResponseData{
			Content: content,
		},
	})
}

func (b *Bot) startMonitor() {
	ticker := time.NewTicker(b.cfg.CheckInterval)
	defer ticker.Stop()

	for range ticker.C {
		ratio, err := FetchRatio()
		if err != nil {
			log.Printf("[monitor] fetch error: %v", err)
			continue
		}

		if b.lastRatio == 0 {
			b.lastRatio = ratio
			continue
		}

		delta := math.Abs(ratio-b.lastRatio) / b.lastRatio
		log.Printf("[monitor] ratio=%.6f prev=%.6f delta=%.4f%%", ratio, b.lastRatio, delta*100)

		if delta >= b.cfg.Threshold {
			direction := "increased"
			if ratio < b.lastRatio {
				direction = "fell"
			}
			lastFee := GetFee(b.lastRatio)
			currentFee := GetFee(ratio)
			feeDelta := math.Abs(currentFee-lastFee) / lastFee

			if feeDelta*100 > b.cfg.MaxFeeChangePercent {
				log.Printf("[monitor] miss trigger: fee change %.2f%% exceeds max (%.0f%%), skipping alert", feeDelta*100, b.cfg.MaxFeeChangePercent)
			} else {
				content := fmt.Sprintf(
					"**Ratio Alert** Vault buffer ratio %s by %.2f%%\nPrevious: `%.4f` → Current: `%.4f`\nCurrent withdrawal fee: `%.2f%%`",
					direction, delta*100, b.lastRatio, ratio, currentFee,
				)
				if _, err := b.session.ChannelMessageSend(b.cfg.AlertChannelID, content); err != nil {
					log.Printf("[monitor] send alert error: %v", err)
				}
			}
		}

		b.lastRatio = ratio
	}
}
