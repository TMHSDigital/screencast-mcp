#pragma warning disable 649
using System;using System.IO;using System.Text;using System.Threading;using System.Diagnostics;using System.Collections.Generic;using System.Runtime.InteropServices;
public static class ScEvents{
 delegate IntPtr Proc(int n,IntPtr w,IntPtr l);
 [DllImport("user32.dll")] static extern IntPtr SetWindowsHookEx(int id,Proc p,IntPtr mod,uint tid);
 [DllImport("user32.dll")] static extern IntPtr CallNextHookEx(IntPtr h,int n,IntPtr w,IntPtr l);
 [DllImport("user32.dll")] static extern int GetMessage(out MSG m,IntPtr h,uint a,uint b);
 [DllImport("user32.dll")] static extern short GetAsyncKeyState(int vk);
 [DllImport("user32.dll")] static extern IntPtr SetProcessDpiAwarenessContext(IntPtr v);
 [DllImport("kernel32.dll")] static extern IntPtr GetModuleHandle(string n);
 [DllImport("kernel32.dll")] static extern void GetSystemTimePreciseAsFileTime(out long t);
 struct MSG{public IntPtr h;public uint m;public IntPtr w;public IntPtr l;public uint t;public int x;public int y;}
 struct MS{public int x;public int y;public uint data;public uint flags;public uint time;public IntPtr extra;}
 struct KB{public uint vk;public uint scan;public uint flags;public uint time;public IntPtr extra;}
 [DllImport("user32.dll")] static extern bool GetLastInputInfo(ref LII i);
 [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
 [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h,IntPtr p);
 [DllImport("user32.dll")] static extern uint MapVirtualKeyEx(uint code,uint type,IntPtr hkl);
 [DllImport("user32.dll")] static extern IntPtr GetKeyboardLayout(uint t);
 [DllImport("user32.dll",EntryPoint="GetWindowThreadProcessId")] static extern uint WindowPid(IntPtr h,out uint pid);
 [DllImport("user32.dll",CharSet=CharSet.Unicode)] static extern int GetWindowText(IntPtr h,StringBuilder s,int n);
 [DllImport("user32.dll")] static extern bool RegisterHotKey(IntPtr h,int id,uint mods,uint vk);
 // Hotkeys (#337): Ctrl+Alt+Shift+M marks, +S stops; told to the server on stdout.
 public static bool Hotkeys;
 static void Say(string s){lock(Console.Out){Console.Out.WriteLine(s);Console.Out.Flush();}}
 [DllImport("user32.dll")] static extern int ToUnicodeEx(uint vk,uint scan,byte[] ks,[Out,MarshalAs(UnmanagedType.LPWStr)] StringBuilder b,int n,uint f,IntPtr hkl);
 struct LII{public uint cb;public uint t;}
 static Proc mp,kp;static StreamWriter w;static bool sc;static double lastMove;static int cx,cy;
 static readonly object wl=new object();static string P;public static int Rot;static int lastRot;
 static HashSet<uint> held=new HashSet<uint>();
 // Focus (#323): 0 off, 1 the foreground app's exe, 2 also its title.
 public static int Focus;static IntPtr lastFg;
 static void CheckFocus(){if(Focus==0)return;IntPtr fg=GetForegroundWindow();if(fg==IntPtr.Zero||fg==lastFg)return;lastFg=fg;
  uint pid;WindowPid(fg,out pid);string exe;try{exe=Process.GetProcessById((int)pid).ProcessName+".exe";}catch{exe="unknown";}
  string d=exe;if(Focus==2){var t=new StringBuilder(512);GetWindowText(fg,t,512);d+="|"+t.ToString().Replace('\r',' ').Replace('\n',' ');}
  Put("focus",cx,cy,d);}
 // Elements (#333): each press is queued and described by UI Automation on
 // its own thread. A UIA call into a busy app can take a while, which must
 // never happen inside the hook.
 public static Func<double,double,string> Describer;static readonly Queue<double[]> clicks=new Queue<double[]>();static readonly AutoResetEvent clickEv=new AutoResetEvent(false);
 static void Press(int x,int y,string b){double t=Now();Line(t,"down",x,y,b);if(Describer!=null){lock(clicks){if(clicks.Count<32)clicks.Enqueue(new double[]{t,x,y});}clickEv.Set();}}
 static void Elements(){while(true){clickEv.WaitOne();while(true){double[] c;lock(clicks){if(clicks.Count==0)break;c=clicks.Dequeue();}string d=null;try{d=Describer(c[1],c[2]);}catch{}if(d!=null)Line(c[0],"elem",(int)c[1],(int)c[2],d);}}}
 static readonly object q=new object();static StringBuilder buf=new StringBuilder();
 static double typeStart=-1,typeLast;static int lastHook=Environment.TickCount;static bool missing;
 static readonly IFormatProvider Inv=System.Globalization.CultureInfo.InvariantCulture;
 static double Now(){long t;GetSystemTimePreciseAsFileTime(out t);return (t-116444736000000000L)/10000.0;}
 // The hooks only append to a buffer; the pump thread writes it. Slow file
 // I/O inside a hook makes Windows drop the hook without notice (#210).
 static void Line(double t,string type,int x,int y,string data){lock(q){buf.Append(t.ToString("F1",Inv)).Append(',').Append(type).Append(',').Append(x).Append(',').Append(y).Append(',').Append(data).Append('\n');}}
 static void Put(string type,int x,int y,string data){Line(Now(),type,x,y,data);}
 static bool Down(int vk){return (GetAsyncKeyState(vk)&0x8000)!=0;}
 static void Seen(){lastHook=Environment.TickCount;if(missing){missing=false;Put("resume",cx,cy,"");}}
 // Typed keys become bursts on a __TYPING_GRAIN_MS__ ms grid, so the log holds no per-key timing.
 static void Typed(){double t=Now();lock(q){if(typeStart<0)typeStart=t;typeLast=t;}}
 static void EndTyping(bool force){double s,e;lock(q){if(typeStart<0||(!force&&Now()-typeLast<__TYPING_GAP_MS__))return;s=typeStart;e=typeLast;typeStart=-1;}
  double g=__TYPING_GRAIN_MS__;double s2=Math.Floor(s/g)*g,e2=Math.Max(s2+g,Math.Ceiling(e/g)*g);Line(s2,"typing",cx,cy,(e2-s2).ToString("F0",Inv));}
 static void Drain(){lock(wl){string s;lock(q){s=buf.ToString();buf.Clear();}if(s.Length>0){w.Write(s);w.Flush();}}}
 static void Quit(){EndTyping(true);Drain();lock(wl){w.Close();}Process.GetCurrentProcess().Kill();}
 // Replay buffers (#258): every Rot ms the log becomes path.1 (replacing the one before), so it never holds much more than two periods.
 static void Rotate(){lock(wl){w.Close();try{string old=P+".1";if(File.Exists(old))File.Delete(old);File.Move(P,old);}catch{}w=new StreamWriter(P,true,new UTF8Encoding(false));}}
 static void Pump(string stop){int tick=0;CheckFocus();while(true){Thread.Sleep(250);tick++;
  EndTyping(false);CheckFocus();
  lock(held){foreach(uint vk in new List<uint>(held)){if(!Down((int)vk))held.Remove(vk);}}
  LII li=new LII();li.cb=8;if(!missing&&GetLastInputInfo(ref li)&&unchecked((int)li.t-lastHook)>__MISSED_INPUT_MS__){missing=true;Put("miss",cx,cy,"");}
  if(tick%4==0)Put("hb",0,0,"");
  if(File.Exists(stop))Quit();
  Drain();
  if(Rot>0&&unchecked(Environment.TickCount-lastRot)>=Rot){lastRot=Environment.TickCount;Rotate();}}}
 static IntPtr Mouse(int n,IntPtr wp,IntPtr lp){
  if(n>=0){Seen();MS s=(MS)Marshal.PtrToStructure(lp,typeof(MS));int m=(int)wp;cx=s.x;cy=s.y;
   if(m==0x200){double t=Now();if(t-lastMove>=__MOVE_SAMPLE_MS__){lastMove=t;Put("move",s.x,s.y,"");}}
   else if(m==0x201)Press(s.x,s.y,"left");else if(m==0x202)Put("up",s.x,s.y,"left");
   else if(m==0x204)Press(s.x,s.y,"right");else if(m==0x205)Put("up",s.x,s.y,"right");
   else if(m==0x207)Press(s.x,s.y,"middle");else if(m==0x208)Put("up",s.x,s.y,"middle");
   else if(m==0x20B||m==0x20C){string b=((s.data>>16)==1)?"x1":"x2";if(m==0x20B)Press(s.x,s.y,b);else Put("up",s.x,s.y,b);}
   else if(m==0x20A||m==0x20E){short d=(short)(s.data>>16);Put("wheel",s.x,s.y,(m==0x20E?"h:":"v:")+(d/120.0).ToString(System.Globalization.CultureInfo.InvariantCulture));}}
  return CallNextHookEx(IntPtr.Zero,n,wp,lp);}
 // Punctuation keys are named by the foreground window's layout (#607):
 // 0xBA is ";" in US English but U+00DC on a German layout.
 static string Name(uint vk){return KeyName(vk,GetKeyboardLayout(GetWindowThreadProcessId(GetForegroundWindow(),IntPtr.Zero)));}
 public static string KeyName(uint vk,IntPtr hkl){
  bool oem=(vk>=0xBA&&vk<=0xC0)||(vk>=0xDB&&vk<=0xDF)||vk==0xE2;
  if(oem){uint c=MapVirtualKeyEx(vk,2,hkl)&0x7FFF;if(c>0x20&&!char.IsControl((char)c))return char.ToUpperInvariant((char)c).ToString();}
  return Fixed(vk);}
 static string Fixed(uint vk){
  if(vk>=0x41&&vk<=0x5A)return ((char)vk).ToString();if(vk>=0x30&&vk<=0x39)return ((char)vk).ToString();
  if(vk>=0x70&&vk<=0x87)return "F"+(vk-0x6F);
  switch(vk){case 0x0D:return "Enter";case 0x09:return "Tab";case 0x1B:return "Esc";case 0x20:return "Space";case 0x08:return "Backspace";case 0x2E:return "Delete";case 0x2D:return "Insert";
   case 0x25:return "Left";case 0x26:return "Up";case 0x27:return "Right";case 0x28:return "Down";case 0x24:return "Home";case 0x23:return "End";case 0x21:return "PageUp";case 0x22:return "PageDown";
   case 0xBB:return "=";case 0xBD:return "-";case 0xBC:return ",";case 0xBE:return ".";case 0xBF:return "/";case 0xC0:return "`";case 0xDB:return "[";case 0xDD:return "]";case 0xBA:return ";";case 0xDE:return "'";case 0xDC:return "\\";}
  return null;}
 static bool IsMod(uint vk){return vk==0x10||vk==0x11||vk==0x12||(vk>=0xA0&&vk<=0xA5)||vk==0x5B||vk==0x5C;}
 // Ctrl+Alt+key types a character on AltGr layouts (Polish, German...): that is text, not a chord.
 static bool Types(KB k,bool shift){var ks=new byte[256];ks[0x11]=ks[0xA2]=ks[0x12]=ks[0xA4]=0x80;if(shift)ks[0x10]=ks[0xA0]=0x80;
  var b=new StringBuilder(8);int r=ToUnicodeEx(k.vk,k.scan,ks,b,8,4,GetKeyboardLayout(GetWindowThreadProcessId(GetForegroundWindow(),IntPtr.Zero)));
  return r<0||(r>0&&b.Length>0&&!char.IsControl(b[0]));}
 static IntPtr Key(int n,IntPtr wp,IntPtr lp){
  if(n>=0){Seen();KB k=(KB)Marshal.PtrToStructure(lp,typeof(KB));int m=(int)wp;bool fresh;
   if(m==0x101||m==0x105){lock(held){held.Remove(k.vk);}}
   else if(m==0x100||m==0x104){lock(held){fresh=!IsMod(k.vk)&&held.Add(k.vk);}
    if(fresh){string chord="";
     if(sc&&!Down(0xA5)){bool ctl=Down(0x11),alt=Down(0x12),win=Down(0x5B)||Down(0x5C),sh=Down(0x10);string nm=Name(k.vk);
      if((ctl||alt||win)&&nm!=null&&!(ctl&&alt&&!win&&Types(k,sh))){chord=(ctl?"Ctrl+":"")+(alt?"Alt+":"")+(sh?"Shift+":"")+(win?"Win+":"")+nm;}}
     if(chord.Length>0)Put("key",cx,cy,chord);else Typed();}}}
  return CallNextHookEx(IntPtr.Zero,n,wp,lp);}
 public static void Run(string path,bool shortcuts,int parent){
  try{SetProcessDpiAwarenessContext(new IntPtr(-4));}catch{}
  sc=shortcuts;P=path;lastRot=Environment.TickCount;w=new StreamWriter(path,true,new UTF8Encoding(false));
  IntPtr mod=GetModuleHandle(null);mp=Mouse;kp=Key;
  if(SetWindowsHookEx(14,mp,mod,0)==IntPtr.Zero||SetWindowsHookEx(13,kp,mod,0)==IntPtr.Zero)throw new Exception("SetWindowsHookEx failed: "+Marshal.GetLastWin32Error());
  var watch=new Thread(()=>{while(true){Thread.Sleep(500);bool gone;try{gone=Process.GetProcessById(parent).HasExited;}catch{gone=true;}if(gone)Quit();}});
  watch.IsBackground=true;watch.Start();
  var pump=new Thread(()=>Pump(path+".stop"));pump.IsBackground=true;pump.Start();
  if(Describer!=null){var ew=new Thread(Elements);ew.IsBackground=true;ew.Start();}
  if(Hotkeys){if(!RegisterHotKey(IntPtr.Zero,1,0x4007,0x4D))Say("hotkey-taken marker");if(!RegisterHotKey(IntPtr.Zero,2,0x4007,0x53))Say("hotkey-taken stop");}
  Say("ready");
  MSG msg;while(GetMessage(out msg,IntPtr.Zero,0,0)>0){if(msg.m==0x312){string a=msg.w.ToInt64()==1?"marker":"stop";Put("hotkey",cx,cy,a);Say("hotkey "+a);}}
 }
}