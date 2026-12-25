import { motion, useAnimation } from "framer-motion";
import type { ReactNode } from "react";
import { Link } from "react-router-dom";
import GitHubLink, { REPOSITORY_URL } from "./components/githublink";

const divStyle = "flex w-[150px] h-[110px] items-center justify-center rounded-3xl";
const linkStyle = "underline underline-offset-4 transition hover:text-white";
const MotionLink = motion.create(Link);

const steps = [
  "The sender opens Send and gets a 4-character code.",
  "The receiver opens Receive and enters that code.",
  "The sender picks a file, the receiver chooses where to save it, and it goes from one browser to the other.",
];

const questions: { question: string; answer: ReactNode }[] = [
  {
    question: "Are my files stored anywhere?",
    answer:
      "No. Our server only helps the two browsers find each other, and the file goes from one to the other, encrypted. If they can't connect directly, the encrypted data passes through a Cloudflare relay, which can't read it and doesn't keep it.",
  },
  {
    question: "Is there a file size limit?",
    answer:
      "SimpleShare doesn't set one. Chrome and Edge on a computer save the file straight to disk as it arrives. Other browsers keep it in memory until it's complete, so a very large file may be too much for them.",
  },
  {
    question: "Do both people need to stay online?",
    answer:
      "Yes. Keep SimpleShare open on both sides until the transfer is complete, because there's no copy in between. If the connection drops for a moment, the transfer picks up where it left off.",
  },
  {
    question: "Do I need an account or an app?",
    answer: "No. It runs in your browser, and it's free.",
  },
  {
    question: "Can I send several files?",
    answer:
      "Yes, one after another with the same code. To send a folder, zip it first.",
  },
  {
    question: "How fast is it?",
    answer:
      "The slower of the two internet connections usually sets the speed. There's no upload to wait for first: the receiver gets the file while it's being sent.",
  },
  {
    question: "Is it open source?",
    answer: (
      <>
        Yes, under the MIT license. The code is on{" "}
        <a href={REPOSITORY_URL} target="_blank" rel="noopener" className={linkStyle}>
          GitHub
        </a>
        .
      </>
    ),
  },
];

export default function Home() {
  const sendControls = useAnimation();
  const receiveControls = useAnimation();

  return (
    <div className="bg-black font-mono text-white">
      <header className="relative flex h-[88svh] min-h-[480px] select-none flex-col items-center justify-center gap-6 overflow-hidden text-2xl font-medium">
        <p className="absolute left-6 top-6 text-xl font-semibold">SimpleShare</p>

        <div className="absolute right-6 top-6">
          <Link
            to="/how-it-works"
            className="rounded-md border border-white px-4 py-2 text-sm transition hover:bg-white hover:text-black"
          >
            How it works
          </Link>
        </div>

        <div className="px-6 text-center">
          <h1 className="text-2xl md:text-3xl">
            Send files straight from browser to browser
          </h1>
          <p className="mt-3 text-base font-normal text-gray-400">
            Free, with no upload and no account.
          </p>
        </div>

        {/* As tall as a button grows, so that the text above stays put. */}
        <div className="flex h-[calc(30vh+2rem)] min-h-[142px] items-center justify-center gap-7">
          <div
            className="p-4"
            onMouseEnter={() => {
              void sendControls.start("hover");
            }}
            onMouseLeave={() => {
              void sendControls.start("initial");
            }}
          >
            <MotionLink
              className={`${divStyle} bg-blue-500`}
              animate={sendControls}
              variants={{
                initial: {
                  scale: 1,
                  width: "150px",
                  height: "110px",
                  transform: "translateX(0px)",
                  fontSize: "20px",
                },
                hover: {
                  width: "30vw",
                  height: "30vh",
                  transform: "translateX(-40%)",
                  fontSize: "40px",
                  transition: { duration: 0.6, type: "spring" },
                },
              }}
              to="/send"
            >
              <motion.div className="select-none p-10">Send</motion.div>
            </MotionLink>
          </div>

          <div
            className="p-4"
            onMouseEnter={() => {
              void receiveControls.start("hover");
            }}
            onMouseLeave={() => {
              void receiveControls.start("initial");
            }}
          >
            <MotionLink
              to="/receive"
              className={`${divStyle} bg-red-500`}
              animate={receiveControls}
              variants={{
                initial: {
                  scale: 1,
                  width: "150px",
                  height: "110px",
                  transform: "translateX(0px)",
                  fontSize: "20px",
                },
                hover: {
                  width: "30vw",
                  height: "30vh",
                  transform: "translateX(40%)",
                  fontSize: "40px",
                  transition: { duration: 0.6, type: "spring" },
                },
              }}
            >
              <motion.div className="p-10">Receive</motion.div>
            </MotionLink>
          </div>
        </div>

        <GitHubLink position="absolute" />
      </header>

      <main className="mx-auto max-w-3xl px-6 pb-24 leading-7 text-gray-400">
        <section>
          <h2 className="text-2xl text-gray-200">How it works</h2>
          <ol className="mt-4 list-decimal space-y-2 pl-6">
            {steps.map((step) => (
              <li key={step}>{step}</li>
            ))}
          </ol>
          <p className="mt-4">
            <Link to="/how-it-works" className={linkStyle}>
              See what happens behind the scenes
            </Link>
          </p>
        </section>

        <section className="mt-14">
          <h2 className="text-2xl text-gray-200">Questions and answers</h2>
          {questions.map(({ question, answer }) => (
            <div key={question} className="mt-6">
              <h3 className="text-lg text-gray-200">{question}</h3>
              <p className="mt-1">{answer}</p>
            </div>
          ))}
        </section>
      </main>
    </div>
  );
}
