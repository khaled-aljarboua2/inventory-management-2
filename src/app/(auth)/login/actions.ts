"use server";

import { createHash } from "node:crypto";

import { headers } from "next/headers";

import { createClient } from "../../../lib/supabase/server";
import {
  createClient as createAdminClient,
} from "@supabase/supabase-js";

/* ============================================================
   Admin Client
============================================================ */

function getAdminClient() {
  const url =
    process.env.NEXT_PUBLIC_SUPABASE_URL;

  const serviceRoleKey =
    process.env.SUPABASE_SERVICE_ROLE_KEY;

  if (!url) {
    throw new Error(
      "NEXT_PUBLIC_SUPABASE_URL غير موجود."
    );
  }

  if (!serviceRoleKey) {
    throw new Error(
      "SUPABASE_SERVICE_ROLE_KEY غير موجود."
    );
  }

  return createAdminClient(
    url,
    serviceRoleKey,
    {
      auth: {
        autoRefreshToken: false,
        persistSession: false,
      },
    }
  );
}

/* ============================================================
   تسجيل الدخول
============================================================ */

function loginServiceUnavailable(
  stage: "rate_limit" | "profile_lookup" | "auth",
  statuses: (number | undefined)[] = [],
) {
  console.error("[AUTH] Login service unavailable", {
    stage,
    statuses: statuses.filter((status) => typeof status === "number"),
  });

  return {
    success: false,
    error: "خدمة تسجيل الدخول غير متاحة مؤقتًا. يرجى المحاولة لاحقًا.",
  };
}

export async function loginWithUsernameOrEmail(
  identifier: string,
  password: string
) {
  try {
    return await performLogin(identifier, password);
  } catch {
    // Do not log raw exceptions, credentials, or request metadata.
    console.error("[AUTH] Unexpected login error");
    return {
      success: false,
      error: "حدث خطأ غير متوقع. يرجى المحاولة لاحقًا.",
    };
  }
}

async function performLogin(identifier: string, password: string) {
  const value =
    identifier.trim();

  if (!value || !password) {
    return {
      success: false,
      error:
        "يرجى إدخال اسم المستخدم أو البريد الإلكتروني وكلمة المرور.",
    };
  }

  const admin =
    getAdminClient();

  const requestHeaders = await headers();
  const clientIp =
    requestHeaders.get("x-forwarded-for")?.split(",")[0]?.trim() ||
    requestHeaders.get("x-real-ip")?.trim() ||
    "unknown";
  const normalizedIdentifier = value.toLowerCase();
  const ipHash = createHash("sha256").update(clientIp).digest("hex");
  const loginHash = createHash("sha256")
    .update(`${clientIp}|${normalizedIdentifier}`)
    .digest("hex");

  const [ipLimit, accountLimit] = await Promise.all([
    admin.rpc("consume_login_rate_limit", {
      client_hash: ipHash,
      request_scope: "login.ip",
      max_requests: 30,
      window_seconds: 900,
    }),
    admin.rpc("consume_login_rate_limit", {
      client_hash: loginHash,
      request_scope: "login.account",
      max_requests: 5,
      window_seconds: 900,
    }),
  ]);

  // Fail closed if either RPC fails or returns an unexpected result.
  if (
    ipLimit.error ||
    accountLimit.error ||
    typeof ipLimit.data !== "boolean" ||
    typeof accountLimit.data !== "boolean"
  ) {
    return loginServiceUnavailable("rate_limit", [
      ipLimit.status,
      accountLimit.status,
    ]);
  }

  if (ipLimit.data !== true || accountLimit.data !== true) {
    return {
      success: false,
      error: "محاولات تسجيل الدخول كثيرة جدًا. حاول مرة أخرى بعد 15 دقيقة.",
    };
  }

  let email = value;

  /* ==========================================================
     البحث عن المستخدم
  ========================================================== */

  let profile = null;

  /* ==========================================================
     Username
  ========================================================== */

  if (!value.includes("@")) {
    const {
      data,
      error,
      status,
    } = await admin
      .from("users")
      .select("id, auth_user_id, email, is_active")
      .eq(
        "username",
        value
      )
      .maybeSingle();

    if (error) {
      return loginServiceUnavailable("profile_lookup", [status]);
    }

    profile = data;
  }

  /* ==========================================================
     Email
  ========================================================== */

  if (value.includes("@")) {
    const {
      data,
      error,
      status,
    } = await admin
      .from("users")
      .select("id, auth_user_id, email, is_active")
      .eq(
        "email",
        value.toLowerCase()
      )
      .maybeSingle();

    if (error) {
      return loginServiceUnavailable("profile_lookup", [status]);
    }

    profile = data;
  }

  /* ==========================================================
     المستخدم غير موجود
  ========================================================== */

  if (
    !profile ||
    !profile.email
  ) {
    return {
      success: false,
      error:
        "اسم المستخدم أو كلمة المرور غير صحيحة.",
    };
  }

  /* ==========================================================
     الحساب غير نشط
  ========================================================== */

  if (!profile.is_active) {
    return {
      success: false,
      error:
        "حسابك غير نشط. يرجى التواصل مع مسؤول النظام.",
    };
  }

  email =
    profile.email;

  /* ==========================================================
     تسجيل الدخول في Supabase Auth
  ========================================================== */

  const supabase =
    await createClient();

  const {
    data: authData,
    error: authError,
  } =
    await supabase.auth.signInWithPassword(
      {
        email,
        password,
      }
    );

  if (authError) {
    const status = authError.status;
    if (status === undefined || status === 0 || status === 408 || status === 429 || status >= 500) {
      return loginServiceUnavailable("auth", [status]);
    }

    return {
      success: false,
      error:
        "اسم المستخدم أو كلمة المرور غير صحيحة.",
    };
  }

  // signInWithPassword يعيد هوية المستخدم الموثقة؛ مطابقتها مع ملفه
  // الذي تم التحقق من نشاطه قبل الدخول يغني عن طلبي شبكة إضافيين.
  if (!authData.user || authData.user.id !== profile.auth_user_id) {
    await supabase.auth.signOut();

    return {
      success: false,
      error: "تعذر التحقق من حساب المستخدم.",
    };
  }

  return {
    success: true,
    error: null,
  };
}
