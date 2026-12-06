import { Router, Request, Response } from "express";
import { ApiResponse } from "../types/index.js";
import prisma from "../lib/prisma.js";
import { requireAuthOrApiKey, requireAdminOrApiKey } from "../middleware/auth.js";
import { linePrice, lineQuantity } from "../lib/pricing.js";
import { lookupIp } from "../lib/geoip.js";

const router = Router();

const BOT_PATTERNS = [
  "googlebot", "bingbot", "yandexbot", "baiduspider",
  "meta-externalads", "facebookexternalhit", "facebookcatalog",
  "twitterbot", "linkedinbot", "slackbot", "telegrambot",
  "whatsapp", "semrushbot", "ahrefsbot", "mj12bot",
  "dotbot", "petalbot", "bytespider", "gptbot",
];

const isBot = (ua: string): boolean => {
  const lower = ua.toLowerCase();
  return BOT_PATTERNS.some((p) => lower.includes(p));
};

// Helper to find cart by identifier (userId or guestId)
// Lines saved before a price change in Products are brought up to the current price.
const findCart = async (identifier: string) => {
  const isUser = identifier.startsWith("user_");
  const cart = await prisma.cart.findUnique({
    where: isUser ? { userId: identifier } : { guestId: identifier },
    include: { items: { include: { product: true } } },
  });
  if (!cart) return cart;

  const stale = cart.items.filter((item) => item.product && linePrice(item.product, item.price) !== item.price);
  if (stale.length === 0) return cart;

  for (const item of stale) {
    item.price = linePrice(item.product, item.price);
    await prisma.cartItem.update({ where: { id: item.id }, data: { price: item.price } });
  }
  cart.totalPrice = cart.items.reduce((sum, item) => sum + item.price * item.quantity, 0);
  await prisma.cart.update({ where: { id: cart.id }, data: { totalPrice: cart.totalPrice } });
  return cart;
};

// ADMIN: Get all carts
router.get("/admin/all", requireAuthOrApiKey, requireAdminOrApiKey, async (req: Request, res: Response<ApiResponse<any>>) => {
  try {
    const carts = await prisma.cart.findMany({
      where: {
        items: {
          some: {} // Only return carts that have at least one item
        }
      },
      include: {
        items: { include: { product: true } },
        user: { select: { email: true, id: true } }
      },
      orderBy: { updatedAt: 'desc' }
    });
    res.json({ success: true, data: carts });
  } catch (error) {
    console.error("Admin fetch carts error:", error);
    res.status(500).json({ success: false, error: "Failed to fetch carts" });
  }
});

// ADMIN: Delete a cart by ID
router.delete("/admin/:id", requireAuthOrApiKey, requireAdminOrApiKey, async (req: Request, res: Response<ApiResponse<any>>) => {
  try {
    await prisma.cart.delete({ where: { id: req.params.id } });
    res.json({ success: true, message: "Cart deleted" });
  } catch (error) {
    console.error("Admin delete cart error:", error);
    res.status(500).json({ success: false, error: "Failed to delete cart" });
  }
});

// GET cart by identifier
router.get("/:identifier", async (req: Request, res: Response<ApiResponse<any>>) => {
  try {
    const { identifier } = req.params;
    const ip = req.ip || req.headers["x-forwarded-for"]?.toString().split(",")[0]?.trim() || "";
    const ua = req.headers["user-agent"] || "";
    let cart = await findCart(identifier);

    if (!cart) {
      const isUser = identifier.startsWith("user_");

      if (isUser) {
        const userExists = await prisma.user.findUnique({ where: { id: identifier } });
        if (!userExists) {
          await prisma.user.create({
            data: {
              id: identifier,
              email: `${identifier}@placeholder.com`,
              role: 'USER'
            }
          });
        }
      }

      const geo = ip ? await lookupIp(ip) : { city: "", country: "" };
      cart = await prisma.cart.create({
        data: {
          ...(isUser ? { userId: identifier } : { guestId: identifier }),
          ipAddress: ip,
          userAgent: ua.substring(0, 500),
          city: geo.city,
          country: geo.country,
          isBot: isBot(ua),
        },
        include: { items: { include: { product: true } } },
      });
    } else if (!cart.ipAddress && ip) {
      const geo = await lookupIp(ip);
      await prisma.cart.update({ where: { id: cart.id }, data: { ipAddress: ip, userAgent: ua.substring(0, 500), city: geo.city, country: geo.country, isBot: isBot(ua) } });
    }

    res.json({ success: true, data: cart });
  } catch (error) {
    console.error("Get cart error:", error);
    res.status(500).json({ success: false, error: "Failed to fetch cart" });
  }
});

// ADD item to cart
router.post(
  "/:identifier/items",
  async (req: Request, res: Response<ApiResponse<any>>) => {
    try {
      const { identifier } = req.params;
      const { productId, price: requestedPrice } = req.body;
      const quantity = lineQuantity(req.body.quantity);
      const ip = req.ip || req.headers["x-forwarded-for"]?.toString().split(",")[0]?.trim() || "";
      const ua = req.headers["user-agent"] || "";

      if (!productId) {
        return res.status(400).json({
          success: false,
          error: "productId is required",
        });
      }

      const product = await prisma.product.findUnique({ where: { id: String(productId) } });
      if (!product) {
        return res.status(404).json({ success: false, error: "Product not found" });
      }
      const price = linePrice(product, requestedPrice);

      let cart = await findCart(identifier);
      if (!cart) {
        const isUser = identifier.startsWith("user_");
        const geo = ip ? await lookupIp(ip) : { city: "", country: "" };
        cart = await prisma.cart.create({
          data: {
            ...(isUser ? { userId: identifier } : { guestId: identifier }),
            ipAddress: ip,
            userAgent: ua.substring(0, 500),
            city: geo.city,
            country: geo.country,
            isBot: isBot(ua),
          },
          include: { items: { include: { product: true } } }
        });
      } else if (ip && cart.ipAddress !== ip) {
        const geo = await lookupIp(ip);
        await prisma.cart.update({ where: { id: cart.id }, data: { ipAddress: ip, userAgent: ua.substring(0, 500), city: geo.city, country: geo.country, isBot: isBot(ua) } });
      }

      const existingItem = await prisma.cartItem.findFirst({
        where: { cartId: cart.id, productId },
      });

      if (existingItem) {
        await prisma.cartItem.update({
          where: { id: existingItem.id },
          data: { quantity: existingItem.quantity + quantity, price },
        });
      } else {
        await prisma.cartItem.create({
          data: {
            cartId: cart.id,
            productId: product.id,
            quantity,
            price,
          },
        });
      }

      // Recalculate total
      const updatedCart = await prisma.cart.findUnique({
        where: { id: cart.id },
        include: { items: true },
      });

      const totalPrice = updatedCart?.items.reduce(
        (sum, item) => sum + item.price * item.quantity,
        0
      ) || 0;

      await prisma.cart.update({
        where: { id: cart.id },
        data: { totalPrice },
      });

      // Refetch with products
      const finalCart = await prisma.cart.findUnique({
        where: { id: cart.id },
        include: { items: { include: { product: true } } },
      });

      res.status(201).json({ success: true, data: finalCart });
    } catch (error: any) {
      console.error("Add item error:", error);
      res.status(500).json({
        success: false,
        error: "Failed to add to cart",
        details: error.message,
        code: error.code // Useful for Prisma errors
      });
    }
  }
);

// UPDATE cart item quantity
router.put(
  "/:identifier/items/:productId",
  async (req: Request, res: Response<ApiResponse<any>>) => {
    try {
      const { identifier, productId } = req.params;
      const { quantity } = req.body;

      if (quantity === undefined) {
        return res.status(400).json({ success: false, error: "quantity is required" });
      }

      const cart = await findCart(identifier);
      if (!cart) {
        return res.status(404).json({ success: false, error: "Cart not found" });
      }

      if (quantity <= 0) {
        await prisma.cartItem.deleteMany({
          where: { cartId: cart.id, productId },
        });
      } else {
        // We know the item exists if we're updating it usually, but let's be safe
        // Prisma update requires unique where. cartId_productId is unique.
        await prisma.cartItem.update({
          where: { cartId_productId: { cartId: cart.id, productId } },
          data: { quantity },
        });
      }

      // Recalculate
      const updatedCart = await prisma.cart.findUnique({
        where: { id: cart.id },
        include: { items: true },
      });

      const totalPrice = updatedCart?.items.reduce(
        (sum, item) => sum + item.price * item.quantity,
        0
      ) || 0;

      await prisma.cart.update({
        where: { id: cart.id },
        data: { totalPrice },
      });

      const finalCart = await prisma.cart.findUnique({
        where: { id: cart.id },
        include: { items: { include: { product: true } } },
      });

      res.json({ success: true, data: finalCart });
    } catch (error) {
      console.error("Update item error:", error);
      res.status(500).json({ success: false, error: "Failed to update cart" });
    }
  }
);

// REMOVE item from cart
router.delete(
  "/:identifier/items/:productId",
  async (req: Request, res: Response<ApiResponse<any>>) => {
    try {
      const { identifier, productId } = req.params;

      const cart = await findCart(identifier);
      if (!cart) {
        return res.status(404).json({ success: false, error: "Cart not found" });
      }

      await prisma.cartItem.deleteMany({
        where: { cartId: cart.id, productId },
      });

      const updatedCart = await prisma.cart.findUnique({
        where: { id: cart.id },
        include: { items: true },
      });

      const totalPrice = updatedCart?.items.reduce(
        (sum, item) => sum + item.price * item.quantity,
        0
      ) || 0;

      await prisma.cart.update({
        where: { id: cart.id },
        data: { totalPrice },
      });

      const finalCart = await prisma.cart.findUnique({
        where: { id: cart.id },
        include: { items: { include: { product: true } } },
      });

      res.json({ success: true, data: finalCart });
    } catch (error) {
      console.error("Remove item error:", error);
      res.status(500).json({ success: false, error: "Failed to remove item" });
    }
  }
);

// CLEAR entire cart
router.delete(
  "/:identifier",
  async (req: Request, res: Response<ApiResponse<null>>) => {
    try {
      const { identifier } = req.params;

      const cart = await findCart(identifier);
      if (!cart) {
        return res.status(404).json({ success: false, error: "Cart not found" });
      }

      await prisma.cartItem.deleteMany({ where: { cartId: cart.id } });
      await prisma.cart.update({
        where: { id: cart.id },
        data: { totalPrice: 0 },
      });

      res.json({ success: true, message: "Cart cleared successfully" });
    } catch (error) {
      console.error("Clear cart error:", error);
      res.status(500).json({ success: false, error: "Failed to clear cart" });
    }
  }
);

export default router;
