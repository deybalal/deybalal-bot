import * as crypto from "crypto";
import type { User as GrammyUser } from "grammy/types";
import prisma from "./db.ts";

export interface TelegramLoginResult {
  success: boolean;
  message: string;
}

const TOKEN_REGEX = /^[a-f0-9]{32,128}$/i;

function generateSlug(length = 10): string {
  const chars = "abcdefghijklmnopqrstuvwxyz0123456789";
  let result = "";
  const bytes = crypto.randomBytes(length);
  for (let i = 0; i < length; i++) {
    result += chars.charAt(bytes[i]! % chars.length);
  }
  return result;
}

async function ensureDefaultPlaylists(userId: string): Promise<void> {
  try {
    const existing = await prisma.playlist.findMany({
      where: { userId },
      select: { isFavorite: true, isDownload: true },
    });

    const hasFavorite = existing.some((p) => p.isFavorite);
    const hasDownload = existing.some((p) => p.isDownload);

    const toCreate = [];
    if (!hasFavorite) {
      toCreate.push({
        id: crypto.randomUUID(),
        name: "موردعلاقه ها",
        description: "آهنگ های موردعلاقه شما",
        isFavorite: true,
        duration: 0,
        userId,
      });
    }
    if (!hasDownload) {
      toCreate.push({
        id: crypto.randomUUID(),
        name: "لیست دانلود",
        description: "آهنگ هایی که میخواهید دانلود کنید. (روی موبایل)",
        isDownload: true,
        duration: 0,
        userId,
        coverArt: "/images/download.png",
      });
    }

    if (toCreate.length > 0) {
      await prisma.playlist.createMany({
        data: toCreate,
        skipDuplicates: true,
      });
    }
  } catch (err) {
    console.error("Error ensuring default playlists for telegram user:", err);
  }
}

/**
 * Verifies a one-time Telegram login token directly against the shared PostgreSQL database.
 * Supports tokens created by both Next.js (`telegram_auth_<token>`) and deybalal-backend.
 */
export async function verifyTelegramLoginToken(
  rawToken: string,
  telegramUser: GrammyUser
): Promise<TelegramLoginResult> {
  const token = rawToken.trim();
  if (!TOKEN_REGEX.test(token)) {
    return {
      success: false,
      message: "توکن ورود نامعتبر است. لطفاً مجدداً از وب‌سایت یا اپلیکیشن تلاش کنید.",
    };
  }

  const verification = await prisma.verification.findFirst({
    where: {
      identifier: {
        in: [`telegram_auth_${token}`, token],
      },
    },
  });

  if (!verification) {
    return {
      success: false,
      message: "درخواست ورود یافت نشد یا منقضی شده است.",
    };
  }

  if (new Date() > verification.expiresAt) {
    await prisma.verification
      .delete({ where: { id: verification.id } })
      .catch(() => {});
    return {
      success: false,
      message: "مهلت زمان ورود به پایان رسیده است. لطفاً مجدداً تلاش کنید.",
    };
  }

  let parsedValue: { status?: string } = {};
  try {
    parsedValue = JSON.parse(verification.value);
  } catch {
    return {
      success: false,
      message: "اطلاعات درخواست ورود نامعتبر است.",
    };
  }

  if (parsedValue.status === "APPROVED") {
    return {
      success: false,
      message: "این درخواست ورود قبلاً تأیید شده است.",
    };
  }

  if (parsedValue.status !== "PENDING") {
    return {
      success: false,
      message: "وضعیت درخواست ورود نامعتبر است.",
    };
  }

  const telegramIdBigInt = BigInt(telegramUser.id);
  const telegramIdStr = telegramUser.id.toString();
  const telegramEmail = `tg_${telegramIdStr}@telegram.deybalal.ir`;

  const existingAccount = await prisma.account.findFirst({
    where: {
      providerId: "telegram",
      accountId: telegramIdStr,
    },
    include: { user: true },
  });

  let user = existingAccount?.user;

  if (!user) {
    user =
      (await prisma.user.findUnique({
        where: { telegramId: telegramIdBigInt },
      })) ?? undefined;
  }

  if (!user) {
    user =
      (await prisma.user.findUnique({
        where: { email: telegramEmail },
      })) ?? undefined;
  }

  const fullName =
    [telegramUser.first_name, telegramUser.last_name]
      .filter(Boolean)
      .join(" ")
      .trim() ||
    telegramUser.username ||
    `کاربر تلگرام (${telegramIdStr})`;

  if (!user) {
    const newUserId = crypto.randomUUID();
    let userSlug = generateSlug(10);
    let slugExists = await prisma.user.findUnique({ where: { userSlug } });
    while (slugExists) {
      userSlug = generateSlug(10);
      slugExists = await prisma.user.findUnique({ where: { userSlug } });
    }

    user = await prisma.user.create({
      data: {
        id: newUserId,
        name: fullName,
        email: telegramEmail,
        emailVerified: true,
        telegramId: telegramIdBigInt,
        telegramUsername: telegramUser.username ?? null,
        telegramFirstName: telegramUser.first_name ?? null,
        telegramLastName: telegramUser.last_name ?? null,
        userSlug,
        role: "user",
        isPrivate: false,
        isBanned: false,
        downloadPreference: 128,
        sendDailyFeatured: true,
        accounts: {
          create: {
            id: crypto.randomUUID(),
            providerId: "telegram",
            accountId: telegramIdStr,
          },
        },
      },
    });
  } else {
    if (user.isBanned) {
      return {
        success: false,
        message: "حساب کاربری شما مسدود شده است.",
      };
    }

    if (!user.telegramId) {
      await prisma.user.update({
        where: { id: user.id },
        data: {
          telegramId: telegramIdBigInt,
          telegramUsername: telegramUser.username ?? user.telegramUsername,
          telegramFirstName: telegramUser.first_name ?? user.telegramFirstName,
          telegramLastName: telegramUser.last_name ?? user.telegramLastName,
        },
      });
    }

    if (!existingAccount) {
      await prisma.account
        .create({
          data: {
            id: crypto.randomUUID(),
            providerId: "telegram",
            accountId: telegramIdStr,
            userId: user.id,
          },
        })
        .catch(() => {});
    }
  }

  if (user.isBanned) {
    return {
      success: false,
      message: "حساب کاربری شما مسدود شده است.",
    };
  }

  await ensureDefaultPlaylists(user.id);

  // Atomically verify PENDING state, create Session, and mark verification APPROVED
  const approved = await prisma.$transaction(async (tx) => {
    const latest = await tx.verification.findUnique({
      where: { id: verification.id },
    });

    if (!latest || new Date() > latest.expiresAt) {
      return false;
    }

    let latestValue: { status?: string } = {};
    try {
      latestValue = JSON.parse(latest.value);
    } catch {
      return false;
    }

    if (latestValue.status !== "PENDING") {
      return false;
    }

    const sessionToken = crypto.randomBytes(32).toString("hex");
    const sessionExpiresAt = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000); // 30 days

    await tx.session.create({
      data: {
        id: crypto.randomUUID(),
        token: sessionToken,
        userId: user.id,
        expiresAt: sessionExpiresAt,
      },
    });

    await tx.verification.update({
      where: { id: verification.id },
      data: {
        value: JSON.stringify({
          status: "APPROVED",
          sessionToken,
          userId: user.id,
          name: user.name,
          userSlug: user.userSlug,
          downloadPreference: user.downloadPreference,
        }),
      },
    });

    return true;
  });

  if (!approved) {
    return {
      success: false,
      message: "درخواست ورود قبلاً استفاده شده یا منقضی شده است.",
    };
  }

  return {
    success: true,
    message: "ورود با موفقیت تأیید شد!",
  };
}
