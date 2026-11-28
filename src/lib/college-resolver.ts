export type CollegeResolutionResult =
  | {
      status: 'resolved';
      fullName: string;
      originalInput: string;
      wasExpanded: boolean;
    }
  | {
      status: 'ambiguous';
      candidates: string[];
      originalInput: string;
    }
  | {
      status: 'unclear';
      originalInput: string;
    };

const EXACT_COLLEGE_ABBREVIATIONS: Record<string, string> = {
  VBIT: 'Vignana Bharathi Institute of Technology',
  CBIT: 'Chaitanya Bharathi Institute of Technology',
  VNRVJIET: 'Vallurupalli Nageswara Rao Vignana Jyothi Institute of Engineering and Technology',
  VNR: 'Vallurupalli Nageswara Rao Vignana Jyothi Institute of Engineering and Technology',
  GRIET: 'Gokaraju Rangaraju Institute of Engineering and Technology',
  JNTUH: 'Jawaharlal Nehru Technological University Hyderabad',
  JNTUK: 'Jawaharlal Nehru Technological University Kakinada',
  JNTUA: 'Jawaharlal Nehru Technological University Anantapur',
  OU: 'Osmania University',
  OUCE: 'University College of Engineering, Osmania University',
  IIITH: 'International Institute of Information Technology, Hyderabad',
  'IIIT-H': 'International Institute of Information Technology, Hyderabad',
  MGIT: 'Mahatma Gandhi Institute of Technology',
  MVSR: 'Maturi Venkata Subba Rao Engineering College',
  CVR: 'CVR College of Engineering',
  BVRIT: 'B V Raju Institute of Technology',
  VASV: 'Vasavi College of Engineering',
  VCE: 'Vasavi College of Engineering',
  MLRIT: 'Marri Laxman Reddy Institute of Technology',
  KMIT: 'Keshav Memorial Institute of Technology',
  SNIST: 'Sreenidhi Institute of Science and Technology',
  IARE: 'Institute of Aeronautical Engineering',
  GNITS: 'G. Narayanamma Institute of Technology and Science',
  VCEH: 'Vardhaman College of Engineering',
  VARDHAMAN: 'Vardhaman College of Engineering',
  NITW: 'National Institute of Technology Warangal',
  IITB: 'Indian Institute of Technology Bombay',
  IITD: 'Indian Institute of Technology Delhi',
  IITM: 'Indian Institute of Technology Madras',
  IITH: 'Indian Institute of Technology Hyderabad',
  IITK: 'Indian Institute of Technology Kanpur',
  IITKGP: 'Indian Institute of Technology Kharagpur',
  RVCE: 'R.V. College of Engineering',
  BMSCE: 'B.M.S. College of Engineering',
  MSRIT: 'M.S. Ramaiah Institute of Technology',
  PESU: 'PES University',
  COEP: 'COEP Technological University',
  VJTI: 'Veermata Jijabai Technological Institute',
  DTU: 'Delhi Technological University',
  NSUT: 'Netaji Subhas University of Technology',
  MJCET: 'Muffakham Jah College of Engineering and Technology',
  DCET: 'Deccan College of Engineering and Technology',
  NGIT: 'Neil Gogte Institute of Technology',
  KMEC: 'Keshav Memorial Engineering College',
  TKR: 'TKR College of Engineering and Technology',
  TKRCET: 'TKR College of Engineering and Technology',
  GCTC: 'Geethanjali College of Engineering and Technology',
  BVRITH: 'BVRIT Hyderabad College of Engineering for Women',
  GNI: 'Guru Nanak Institutions Technical Campus',
  GNITC: 'Guru Nanak Institute of Technology',
  CBITG: 'Chaitanya Bharathi Institute of Technology',
  UOH: 'University of Hyderabad',
  HCU: 'University of Hyderabad',
};

const AMBIGUOUS_COLLEGE_ABBREVIATIONS: Record<string, string[]> = {
  CMR: [
    'CMR Institute of Technology',
    'CMR College of Engineering & Technology',
    'CMR Technical Campus',
    'CMR Engineering College',
  ],
  VIT: [
    'Vellore Institute of Technology',
    'VIT-AP University',
    'VIT Bhopal University',
    'Vishwakarma Institute of Technology, Pune',
  ],
  MIT: [
    'Manipal Institute of Technology',
    'Madras Institute of Technology',
    'MIT World Peace University, Pune',
    'Muzaffarpur Institute of Technology',
  ],
  AU: [
    'Andhra University',
    'Anna University',
    'Anurag University',
    'University of Allahabad',
  ],
  SRM: [
    'SRM Institute of Science and Technology, Kattankulathur',
    'SRM University AP',
    'SRM University Delhi-NCR',
  ],
  GITAM: [
    'GITAM (Deemed to be University), Visakhapatnam',
    'GITAM (Deemed to be University), Hyderabad',
    'GITAM (Deemed to be University), Bengaluru',
  ],
  BITS: [
    'Birla Institute of Technology and Science, Pilani',
    'BITS Pilani, Hyderabad Campus',
    'BITS Pilani, K K Birla Goa Campus',
  ],
  KLU: [
    'Koneru Lakshmaiah Education Foundation (KL University), Vijayawada',
    'KL University, Hyderabad',
  ],
  KL: [
    'Koneru Lakshmaiah Education Foundation (KL University), Vijayawada',
    'KL University, Hyderabad',
  ],
  NIT: [
    'National Institute of Technology Warangal',
    'National Institute of Technology Karnataka, Surathkal',
    'National Institute of Technology Tiruchirappalli',
    'National Institute of Technology Calicut',
  ],
  IIT: [
    'Indian Institute of Technology Hyderabad',
    'Indian Institute of Technology Madras',
    'Indian Institute of Technology Bombay',
    'Indian Institute of Technology Delhi',
  ],
  IIIT: [
    'International Institute of Information Technology, Hyderabad',
    'International Institute of Information Technology, Bangalore',
    'Indian Institute of Information Technology Allahabad',
  ],
  MALLA: [
    'Malla Reddy College of Engineering and Technology',
    'Malla Reddy Engineering College',
    'Malla Reddy Institute of Technology and Science',
    'Malla Reddy University',
  ],
  MRCE: [
    'Malla Reddy College of Engineering',
    'Malla Reddy College of Engineering and Technology',
  ],
  MREC: [
    'Malla Reddy Engineering College',
    'Malla Reddy Engineering College for Women',
  ],
};

const ALL_KNOWN_FULL_NAMES = Array.from(
  new Set([
    ...Object.values(EXACT_COLLEGE_ABBREVIATIONS),
    ...Object.values(AMBIGUOUS_COLLEGE_ABBREVIATIONS).flat(),
  ])
);

export function resolveCollegeInput(rawInput: string): CollegeResolutionResult {
  const trimmed = rawInput.trim().replace(/\s+/g, ' ');
  if (!trimmed || trimmed.length < 2) {
    return { status: 'unclear', originalInput: rawInput };
  }

  const normalizedKey = trimmed.toUpperCase().replace(/[^A-Z0-9-]/g, '');
  const spacedUpper = trimmed.toUpperCase();

  // 1. Check exact unambiguous abbreviation
  if (EXACT_COLLEGE_ABBREVIATIONS[normalizedKey]) {
    return {
      status: 'resolved',
      fullName: EXACT_COLLEGE_ABBREVIATIONS[normalizedKey],
      originalInput: trimmed,
      wasExpanded: true,
    };
  }

  // 2. Check known ambiguous abbreviations
  if (AMBIGUOUS_COLLEGE_ABBREVIATIONS[normalizedKey]) {
    return {
      status: 'ambiguous',
      candidates: AMBIGUOUS_COLLEGE_ABBREVIATIONS[normalizedKey],
      originalInput: trimmed,
    };
  }

  // 3. Check exact match against full college names (case-insensitive)
  const exactFull = ALL_KNOWN_FULL_NAMES.find(
    (name) => name.toLowerCase() === trimmed.toLowerCase()
  );
  if (exactFull) {
    return {
      status: 'resolved',
      fullName: exactFull,
      originalInput: trimmed,
      wasExpanded: false,
    };
  }

  // 4. If user typed a multi-word full college name (e.g., >= 2 words and >= 12 chars)
  const words = trimmed.split(' ').filter(Boolean);
  if (words.length >= 2 && trimmed.length >= 10) {
    return {
      status: 'resolved',
      fullName: trimmed,
      originalInput: trimmed,
      wasExpanded: false,
    };
  }

  // 5. Partial match against known full names if user typed a short keyword like "Malla" or "Vignana"
  const partialMatches = ALL_KNOWN_FULL_NAMES.filter((name) =>
    name.toUpperCase().includes(spacedUpper)
  );
  if (partialMatches.length === 1 && trimmed.length >= 5) {
    return {
      status: 'resolved',
      fullName: partialMatches[0],
      originalInput: trimmed,
      wasExpanded: true,
    };
  }
  if (partialMatches.length > 1) {
    return {
      status: 'ambiguous',
      candidates: partialMatches.slice(0, 5),
      originalInput: trimmed,
    };
  }

  // 6. Never guess an uncertain short abbreviation
  return { status: 'unclear', originalInput: trimmed };
}
