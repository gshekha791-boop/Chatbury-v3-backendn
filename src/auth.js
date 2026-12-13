const SUPABASE_URL = () => process.env.SUPABASE_URL?.replace(/\/$/, "");
const PUBLISHABLE_KEY = () => process.env.SUPABASE_PUBLISHABLE_KEY || process.env.SUPABASE_ANON_KEY;

export async function requireUser(req, res, next) {
  try {
    const header = req.headers.authorization || "";
    const match = header.match(/^Bearer\s+(.+)$/i);
    const url = SUPABASE_URL();
    const key = PUBLISHABLE_KEY();
    if (!match || !url || !key) {
      return res.status(401).json({ error: "A valid Supabase session is required." });
    }

    const response = await fetch(`${url}/auth/v1/user`, {
      headers: {
        apikey: key,
        Authorization: `Bearer ${match[1]}`
      }
    });
    if (!response.ok) {
      return res.status(401).json({ error: "Your Supabase session is invalid or expired. Please sign in again." });
    }

    const user = await response.json();
    if (!user?.id) return res.status(401).json({ error: "Unable to identify the signed-in user." });
    req.user = { uid: user.id, email: user.email || null };
    return next();
  } catch (error) {
    console.error("Supabase authentication failed:", error.message);
    return res.status(401).json({ error: "Authentication could not be verified. Please try again." });
  }
}
