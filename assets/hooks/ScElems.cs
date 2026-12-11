using System;using System.Diagnostics;using System.Windows.Automation;
public static class ScElems{
 static string Clean(string s){return (s??"").Replace('\r',' ').Replace('\n',' ').Trim();}
 public static string At(double x,double y){AutomationElement el=AutomationElement.FromPoint(new System.Windows.Point(x,y));if(el==null)return null;var cur=el.Current;
  string role=cur.ControlType==null?"":cur.ControlType.ProgrammaticName.Replace("ControlType.","");
  string name=cur.IsPassword?"":Clean(cur.Name);if(name.Length>200)name=name.Substring(0,200);
  string exe;try{exe=Process.GetProcessById(cur.ProcessId).ProcessName+".exe";}catch{exe="";}
  return role+"|"+exe+"|"+Clean(cur.AutomationId).Replace('|',' ')+"|"+name;}
}