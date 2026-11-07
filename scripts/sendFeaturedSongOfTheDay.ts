import { Bot, InlineKeyboard } from "grammy";
import "dotenv/config";
import prisma from "../src/db.ts";

const token = process.env.BOT_TOKEN;

if (!token) {
  throw new Error("BOT_TOKEN is not configured");
}

const bot = new Bot(token);

async function sendFeaturedSong() {
  console.log("Starting sendFeaturedSong job...");

  try {
    // 1. Get the most recent SongOfTheDay
    const featured = await prisma.songOfTheDay.findFirst({
      orderBy: { createdAt: "desc" },
      include: {
        song: {
          include: {
            telegram: true,
          },
        },
      },
    });

    if (!featured?.song?.telegram) {
      console.log("No featured song found or missing telegram data.");
      return;
    }

    const { song } = featured;

    // 2. Get users who opted in
    const users = await prisma.user.findMany({
      where: {
        sendDailyFeatured: true,
        telegramId: { not: null },
      },
      select: {
        telegramId: true,
      },
    });

    if (!users.length) {
      console.log("No users to send to.");
      return;
    }

    console.log(`Found ${users.length} users to send today's featured song.`);

    const inline = new InlineKeyboard()
      .text("🎧 نمایش", `s:${song.id}`)
      .row()
      .text("🎵 موزیک بعدی", "random")
      .row()
      .text("غیرفعال کردن", "featured");

    // 3. Select the available audio file
    const fileId =
      song.telegram.file_id_128 ||
      song.telegram.file_id_320 ||
      song.telegram.file_id_64 ||
      "";

    if (!fileId) {
      console.log("No audio file ID for featured song.");
      return;
    }

    // 4. Broadcast to users
    let successCount = 0;
    let failureCount = 0;

    for (const user of users) {
      if (!user.telegramId) continue;

      try {
        await bot.api.sendAudio(user.telegramId.toString(), fileId, {
          caption: `🔥 آهنگ ویژه امروز!\n\n${song.title} از ${song.artist}`,
          duration: song.duration,
          performer: song.artist || "None",
          title: `${song.title} از ${song.artist}`,
          parse_mode: "HTML",
          reply_markup: inline,
        });

        successCount++;
      } catch (err) {
        failureCount++;
        console.error(`Failed to send to Telegram ID: ${user.telegramId}`, err);
      }

      // Small delay to avoid hitting Telegram API rate limits
      await new Promise((res) => setTimeout(res, 50));
    }

    console.log(
      `Featured song broadcast completed. Success: ${successCount}, Failed: ${failureCount}`
    );
  } catch (error) {
    console.error("Error sending featured song:", error);
    process.exitCode = 1;
  } finally {
    await prisma.$disconnect();
  }
}

sendFeaturedSong();
