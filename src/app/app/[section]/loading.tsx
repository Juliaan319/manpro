import Image from "next/image";
export default function Loading() {
  return (
    <main className="loading" aria-busy="true">
      <Image
        src="/images/ukp.png"
        width={64}
        height={64}
        alt="Universitas Kristen Petra"
      />
    </main>
  );
}
