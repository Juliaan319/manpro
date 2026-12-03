import AuthForm from "@/components/auth-form";
import { redirect } from "next/navigation";
import { actor } from "@/lib/auth";

export default async function AdminLogin() {
  const user = await actor().catch(() => null);
  if (user) redirect("/app/dashboard");
  return <AuthForm admin />;
}
